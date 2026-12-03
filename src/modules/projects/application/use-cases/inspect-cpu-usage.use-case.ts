import Docker from 'dockerode';
import fs from 'fs';
import { exec } from 'child_process';
import { promisify } from 'util';
import { hostService } from '../../../../shared/infrastructure/services/host-metrics.service';
import { projectsFacadeUseCase } from './projects-facade.use-case';

const execAsync = promisify(exec);

export interface CpuInspectorContainerItem {
  id: string;
  name: string;
  projectName: string;
  role: string;
  image: string;
  state: string;
  cpuPercent: number;
  hostSharePercent: number;
  memoryBytes: number;
}

export interface CpuInspectorProcessItem {
  containerName: string;
  projectName: string;
  pid: string;
  cpuPercent: number;
  memPercent: number;
  elapsed: string;
  command: string;
}

export interface CpuInspectorIpActivityItem {
  ip: string;
  activeSockets: number;
  recentHits: number;
  sampleTargets: string[];
  classification: 'normal' | 'elevated' | 'suspicious';
  reason?: string;
}

export interface CpuInspectorReport {
  scope: 'project' | 'host';
  projectName: string;
  sampledAt: string;
  hostCores: number;
  hostCpuPercent: number;
  scopeCpuPercent: number;
  normalizedHostSharePercent: number;
  scopeMemoryBytes: number;
  containers: CpuInspectorContainerItem[];
  processes: CpuInspectorProcessItem[];
  activeIps: CpuInspectorIpActivityItem[];
}

function isPrivateOrLoopbackIp(ip: string): boolean {
  const clean = ip.trim().replace(/^::ffff:/i, '');
  if (
    !clean ||
    clean === '127.0.0.1' ||
    clean === '::1' ||
    clean === '0.0.0.0' ||
    clean === '::'
  ) {
    return true;
  }
  if (clean.startsWith('10.') || clean.startsWith('192.168.')) return true;
  const m172 = /^172\.(\d+)\./.exec(clean);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function decodeProcNetHexIpv4(hexIpPort: string): { ip: string; port: number } | null {
  const [hexIp, hexPort] = (hexIpPort || '').split(':');
  if (!hexIp || hexIp.length !== 8 || !hexPort) return null;
  const bytes = [
    parseInt(hexIp.slice(6, 8), 16),
    parseInt(hexIp.slice(4, 6), 16),
    parseInt(hexIp.slice(2, 4), 16),
    parseInt(hexIp.slice(0, 2), 16),
  ];
  if (bytes.some((b) => Number.isNaN(b))) return null;
  return {
    ip: bytes.join('.'),
    port: parseInt(hexPort, 16) || 0,
  };
}

export class InspectCpuUsageUseCase {
  private readonly docker: Docker;

  constructor() {
    this.docker = new Docker({
      socketPath: process.env.DOCKER_SOCKET || '/var/run/docker.sock',
    });
  }

  private async inspectContainerProcesses(
    containerId: string,
    containerName: string,
    projectName: string
  ): Promise<CpuInspectorProcessItem[]> {
    const container = this.docker.getContainer(containerId);
    try {
      const topData: any = await container.top({
        ps_args: '-eo pid,pcpu,pmem,etime,args',
      });
      const titles: string[] = (topData?.Titles || []).map((t: string) =>
        String(t).toUpperCase()
      );
      const rows: string[][] = topData?.Processes || [];
      const pidIdx = titles.findIndex((t) => t.includes('PID'));
      const cpuIdx = titles.findIndex((t) => t.includes('CPU'));
      const memIdx = titles.findIndex((t) => t.includes('MEM'));
      const timeIdx = titles.findIndex(
        (t) => t.includes('ELAPSED') || t.includes('TIME')
      );
      const cmdIdx =
        titles.findIndex(
          (t) => t.includes('COMMAND') || t.includes('ARGS') || t.includes('CMD')
        );

      return rows.map((r) => ({
        containerName,
        projectName,
        pid: String(r[pidIdx >= 0 ? pidIdx : 0] || '-'),
        cpuPercent: parseFloat(String(r[cpuIdx >= 0 ? cpuIdx : 1] || '0')) || 0,
        memPercent: parseFloat(String(r[memIdx >= 0 ? memIdx : 2] || '0')) || 0,
        elapsed: String(r[timeIdx >= 0 ? timeIdx : 3] || '-'),
        command: String(
          r[cmdIdx >= 0 ? cmdIdx : r.length - 1] || ''
        ).slice(0, 240),
      }));
    } catch {
      // Fallback para imágenes BusyBox/Alpine donde docker top usa ps estándar
      try {
        const fallbackTop: any = await container.top();
        const rows: string[][] = fallbackTop?.Processes || [];
        return rows.map((r) => ({
          containerName,
          projectName,
          pid: String(r[1] || r[0] || '-'),
          cpuPercent: 0,
          memPercent: 0,
          elapsed: '-',
          command: String(r[r.length - 1] || '').slice(0, 240),
        }));
      } catch {
        return [];
      }
    }
  }

  private collectSocketConnectionsByIp(ipMap: Map<string, {
    activeSockets: number;
    recentHits: number;
    targets: Set<string>;
    suspiciousReasons: Set<string>;
  }>): void {
    try {
      if (!fs.existsSync('/proc/net/tcp')) return;
      const lines = fs.readFileSync('/proc/net/tcp', 'utf-8').split('\n').slice(1);
      for (const line of lines) {
        const cols = line.trim().split(/\s+/);
        if (cols.length < 4) continue;
        const local = decodeProcNetHexIpv4(cols[1]);
        const remote = decodeProcNetHexIpv4(cols[2]);
        const stateHex = cols[3];
        // Ignorar LISTEN (0A) o direcciones remotas vacías/locales
        if (!remote || stateHex === '0A' || isPrivateOrLoopbackIp(remote.ip)) {
          continue;
        }
        const entry = ipMap.get(remote.ip) || {
          activeSockets: 0,
          recentHits: 0,
          targets: new Set<string>(),
          suspiciousReasons: new Set<string>(),
        };
        entry.activeSockets += 1;
        if (local?.port) {
          entry.targets.add(`puerto :${local.port}`);
        }
        ipMap.set(remote.ip, entry);
      }
    } catch {
      // ignore
    }
  }

  private async collectRecentTrafficFromLogs(
    containerIds: Array<{ id: string; name: string }>,
    projectDomains: string[],
    isHostScope: boolean,
    ipMap: Map<
      string,
      {
        activeSockets: number;
        recentHits: number;
        targets: Set<string>;
        suspiciousReasons: Set<string>;
      }
    >
  ): Promise<void> {
    const suspiciousPatterns = [
      /DisallowedHost/i,
      /\.env/i,
      /wp-admin|wp-login|xmlrpc\.php/i,
      /phpmyadmin|pma/i,
      /\.git\/config/i,
      /cgi-bin|boaform|actuator/i,
    ];

    const targetsToRead = [...containerIds];
    // Incluir siempre alpanel_caddy para correlacionar IPs reales del reverse proxy hacia los dominios del proyecto
    if (!targetsToRead.some((c) => c.name === 'alpanel_caddy')) {
      targetsToRead.push({ id: 'alpanel_caddy', name: 'alpanel_caddy' });
    }

    const domainLowerSet = new Set(projectDomains.map((d) => d.toLowerCase()));

    await Promise.all(
      targetsToRead.slice(0, 6).map(async (c) => {
        try {
          const { stdout, stderr } = await execAsync(
            `docker logs --tail 220 ${c.id} 2>&1 || true`,
            { timeout: 3500, maxBuffer: 2 * 1024 * 1024 }
          );
          const raw = `${stdout || ''}\n${stderr || ''}`;
          const lines = raw.split('\n');

          for (const line of lines) {
            if (!line.trim()) continue;

            // Si estamos filtrando un proyecto específico y leemos Caddy, filtrar por sus dominios
            if (
              !isHostScope &&
              c.name === 'alpanel_caddy' &&
              domainLowerSet.size > 0
            ) {
              const lower = line.toLowerCase();
              let matchesDomain = false;
              for (const d of domainLowerSet) {
                if (lower.includes(d)) {
                  matchesDomain = true;
                  break;
                }
              }
              if (!matchesDomain) continue;
            }

            // Intentar parsear JSON estructurado de Caddy si aplica
            if (line.trim().startsWith('{') && line.includes('"request"')) {
              try {
                const parsed = JSON.parse(line);
                const req = parsed?.request || {};
                const rawIp = String(
                  req.client_ip ||
                    (req.remote_ip ? req.remote_ip : '') ||
                    String(req.remote_addr || '').split(':')[0] ||
                    ''
                ).replace(/^::ffff:/i, '');
                if (rawIp && !isPrivateOrLoopbackIp(rawIp)) {
                  const entry = ipMap.get(rawIp) || {
                    activeSockets: 0,
                    recentHits: 0,
                    targets: new Set<string>(),
                    suspiciousReasons: new Set<string>(),
                  };
                  entry.recentHits += 1;
                  const hostHdr = req.host ? String(req.host) : '';
                  const uri = req.uri ? String(req.uri).slice(0, 60) : '/';
                  entry.targets.add(
                    `${req.method || 'GET'} ${hostHdr}${uri}`
                  );
                  for (const pat of suspiciousPatterns) {
                    if (pat.test(uri)) {
                      entry.suspiciousReasons.add(`Ruta de escaneo (${uri.slice(0, 32)})`);
                    }
                  }
                  ipMap.set(rawIp, entry);
                }
                continue;
              } catch {
                // Continuar con extracción regex estándar
              }
            }

            const ipv4Matches = line.match(
              /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g
            );
            if (!ipv4Matches) continue;

            for (const candidateIp of ipv4Matches) {
              if (isPrivateOrLoopbackIp(candidateIp)) continue;
              const entry = ipMap.get(candidateIp) || {
                activeSockets: 0,
                recentHits: 0,
                targets: new Set<string>(),
                suspiciousReasons: new Set<string>(),
              };
              entry.recentHits += 1;

              const methodPath = /\b(GET|POST|PUT|DELETE|PATCH|HEAD)\s+([^\s"]+)/.exec(
                line
              );
              if (methodPath) {
                entry.targets.add(
                  `${methodPath[1]} ${methodPath[2].slice(0, 55)}`
                );
              } else {
                entry.targets.add(`contenedor ${c.name}`);
              }

              for (const pat of suspiciousPatterns) {
                if (pat.test(line)) {
                  entry.suspiciousReasons.add('Patrón de escaneo / Host inválido');
                }
              }
              ipMap.set(candidateIp, entry);
              break;
            }
          }
        } catch {
          // ignore container log read error
        }
      })
    );
  }

  async execute(targetName: string): Promise<CpuInspectorReport> {
    const isHostScope = !targetName || targetName === '__host__';
    const [host, allProjects] = await Promise.all([
      hostService.getHostMetrics(),
      projectsFacadeUseCase.listProjects(),
    ]);

    const hostCores = Math.max(1, host.cpu.cores || 1);
    const matchedProjects = isHostScope
      ? allProjects
      : allProjects.filter(
          (p) => p.name.toLowerCase() === targetName.toLowerCase()
        );

    const containers: CpuInspectorContainerItem[] = [];
    const runningTargetsForTop: Array<{
      id: string;
      name: string;
      projectName: string;
    }> = [];
    const projectDomains: string[] = [];

    for (const proj of matchedProjects) {
      for (const d of proj.domains || []) {
        projectDomains.push(d);
      }
      for (const c of proj.containers || []) {
        const cpu = Number(c.cpuPercent || 0);
        const hostShare = Math.round((cpu / hostCores) * 10) / 10;
        containers.push({
          id: c.id,
          name: c.name,
          projectName: proj.name,
          role: c.role,
          image: c.image,
          state: c.state,
          cpuPercent: cpu,
          hostSharePercent: hostShare,
          memoryBytes: Number(c.memoryBytes || 0),
        });
        if (c.state === 'running') {
          runningTargetsForTop.push({
            id: c.id,
            name: c.name,
            projectName: proj.name,
          });
        }
      }
    }

    containers.sort(
      (a, b) => b.cpuPercent - a.cpuPercent || b.memoryBytes - a.memoryBytes
    );

    // Inspeccionar procesos internos de los contenedores activos con mayor actividad (hasta 10 en paralelo)
    const topTargets = [...runningTargetsForTop]
      .sort((a, b) => {
        const ca = containers.find((x) => x.id === a.id)?.cpuPercent || 0;
        const cb = containers.find((x) => x.id === b.id)?.cpuPercent || 0;
        return cb - ca;
      })
      .slice(0, 10);

    const processLists = await Promise.all(
      topTargets.map((t) =>
        this.inspectContainerProcesses(t.id, t.name, t.projectName)
      )
    );
    const processes = processLists
      .flat()
      .sort(
        (a, b) => b.cpuPercent - a.cpuPercent || b.memPercent - a.memPercent
      )
      .slice(0, 35);

    const ipMap = new Map<
      string,
      {
        activeSockets: number;
        recentHits: number;
        targets: Set<string>;
        suspiciousReasons: Set<string>;
      }
    >();

    if (isHostScope || targetName.toLowerCase() === 'alpanel') {
      this.collectSocketConnectionsByIp(ipMap);
    }
    await this.collectRecentTrafficFromLogs(
      topTargets.map((t) => ({ id: t.id, name: t.name })),
      projectDomains,
      isHostScope,
      ipMap
    );

    const activeIps: CpuInspectorIpActivityItem[] = Array.from(ipMap.entries())
      .map(([ip, info]) => {
        let classification: 'normal' | 'elevated' | 'suspicious' = 'normal';
        let reason: string | undefined;
        if (info.suspiciousReasons.size > 0) {
          classification = 'suspicious';
          reason = Array.from(info.suspiciousReasons)[0];
        } else if (info.activeSockets >= 12 || info.recentHits >= 60) {
          classification = 'elevated';
          reason = 'Alta frecuencia de peticiones recientes';
        }
        return {
          ip,
          activeSockets: info.activeSockets,
          recentHits: info.recentHits,
          sampleTargets: Array.from(info.targets).slice(0, 4),
          classification,
          reason,
        };
      })
      .sort(
        (a, b) =>
          b.activeSockets * 5 +
          b.recentHits -
          (a.activeSockets * 5 + a.recentHits)
      )
      .slice(0, 20);

    const scopeCpuPercent =
      Math.round(
        containers.reduce((acc, c) => acc + c.cpuPercent, 0) * 10
      ) / 10;
    const normalizedHostSharePercent = Math.min(
      100,
      Math.round((scopeCpuPercent / hostCores) * 10) / 10
    );
    const scopeMemoryBytes = containers.reduce(
      (acc, c) => acc + c.memoryBytes,
      0
    );

    return {
      scope: isHostScope ? 'host' : 'project',
      projectName: isHostScope ? '__host__' : matchedProjects[0]?.name || targetName,
      sampledAt: new Date().toISOString(),
      hostCores,
      hostCpuPercent: host.cpu.usagePercent,
      scopeCpuPercent,
      normalizedHostSharePercent,
      scopeMemoryBytes,
      containers,
      processes,
      activeIps,
    };
  }
}

export const inspectCpuUsageUseCase = new InspectCpuUsageUseCase();
