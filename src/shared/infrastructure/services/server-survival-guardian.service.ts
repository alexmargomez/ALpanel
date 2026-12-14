import { exec } from 'child_process';
import { promisify } from 'util';
import { hostService } from './host-metrics.service';
import { resourceGuardService } from './resource-guard.service';
import { projectsFacadeUseCase } from '../../../modules/projects/application/use-cases/projects-facade.use-case';
import { inspectCpuUsageUseCase } from '../../../modules/projects/application/use-cases/inspect-cpu-usage.use-case';
import { manageAuditLogsUseCase } from '../../../modules/security/application/use-cases/manage-audit-logs.use-case';
import { domainsService } from '../../../modules/domains/application/use-cases/manage-domains.use-case';

const execAsync = promisify(exec);

export interface GuardianThrottleState {
  containerName: string;
  projectName: string;
  cpusLimit: number;
  appliedAt: string;
  expiresAtMs: number;
  reason: string;
}

export interface GuardianInterventionEvent {
  timestamp: string;
  type: 'RAM_RESCUE' | 'CPU_THROTTLE' | 'CPU_RESTORE' | 'EXTERNAL_IP_BLOCK';
  target: string;
  detail: string;
}

export interface ServerGuardianStatus {
  active: boolean;
  highCpuStreak: number;
  throttledContainers: GuardianThrottleState[];
  recentEvents: GuardianInterventionEvent[];
}

const SACRED_CONTAINERS = new Set([
  'alpanel_server',
  'alpanel_db',
  'alpanel_caddy',
  'sm_server_panel',
  'sm_panel_db',
  'sm_panel_caddy',
]);

export class ServerSurvivalGuardianService {
  private timer: NodeJS.Timeout | null = null;
  private runningTick = false;
  private highCpuStreak = 0;
  private lastRamRescueMs = 0;
  private lastExternalScanMs = 0;
  private throttledContainers = new Map<string, GuardianThrottleState>();
  private recentEvents: GuardianInterventionEvent[] = [];

  start(): void {
    if (this.timer || process.env.JEST_WORKER_ID) return;
    this.timer = setInterval(() => {
      this.tick().catch(() => null);
    }, 5000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private pushEvent(ev: GuardianInterventionEvent): void {
    this.recentEvents.unshift(ev);
    if (this.recentEvents.length > 25) {
      this.recentEvents.pop();
    }
  }

  getStatus(): ServerGuardianStatus {
    return {
      active: Boolean(this.timer) || !process.env.JEST_WORKER_ID,
      highCpuStreak: this.highCpuStreak,
      throttledContainers: Array.from(this.throttledContainers.values()),
      recentEvents: [...this.recentEvents],
    };
  }

  async applyContainerCpuLimit(
    containerName: string,
    projectName: string,
    cpusLimit: number,
    durationSec = 180,
    reason = 'Límite preventivo de CPU'
  ): Promise<{ success: boolean; cpusLimit: number }> {
    const safeName = containerName.replace(/[^a-zA-Z0-9._-]/g, '');
    if (!safeName) {
      throw new Error('Nombre de contenedor inválido.');
    }
    if (cpusLimit <= 0) {
      // Restaurar cuota ilimitada (--cpus=0 o cpu-quota=-1)
      await execAsync(
        `docker update --cpu-quota=-1 "${safeName}" 2>/dev/null || true`,
        { timeout: 10000 }
      );
      this.throttledContainers.delete(safeName);
      this.pushEvent({
        timestamp: new Date().toISOString(),
        type: 'CPU_RESTORE',
        target: safeName,
        detail: `Cuota de CPU restaurada a normal en ${safeName}`,
      });
      return { success: true, cpusLimit: 0 };
    }

    const rounded = Math.max(0.2, Math.round(cpusLimit * 100) / 100);
    await execAsync(`docker update --cpus="${rounded}" "${safeName}"`, {
      timeout: 10000,
    });
    this.throttledContainers.set(safeName, {
      containerName: safeName,
      projectName,
      cpusLimit: rounded,
      appliedAt: new Date().toISOString(),
      expiresAtMs: Date.now() + durationSec * 1000,
      reason,
    });
    this.pushEvent({
      timestamp: new Date().toISOString(),
      type: 'CPU_THROTTLE',
      target: safeName,
      detail: `CPU limitada a ${rounded} vCPU (${reason})`,
    });
    return { success: true, cpusLimit: rounded };
  }

  async tick(): Promise<void> {
    if (this.runningTick) return;
    this.runningTick = true;

    try {
      const [host, memSnap] = await Promise.all([
        hostService.getHostMetrics(),
        Promise.resolve(resourceGuardService.readLiveMemorySnapshot()),
      ]);

      manageAuditLogsUseCase.updateLiveHostLoad(
        host.cpu.usagePercent,
        memSnap.usagePercent
      );

      const nowMs = Date.now();

      // 1. Restaurar automáticamente contenedores cuyo freno temporal expiró cuando la CPU del host ya es saludable
      if (host.cpu.usagePercent < 70 && this.throttledContainers.size > 0) {
        for (const [cName, state] of this.throttledContainers.entries()) {
          if (nowMs >= state.expiresAtMs) {
            await this.applyContainerCpuLimit(cName, state.projectName, 0).catch(
              () => null
            );
            await manageAuditLogsUseCase
              .recordAudit(
                'AUTO_SHIELD_CPU_RESTORE',
                `Cuota CPU restaurada automáticamente en ${cName} (CPU Host: ${host.cpu.usagePercent}%)`,
                '127.0.0.1',
                'ok'
              )
              .catch(() => null);
          }
        }
      }

      // 2. DEFENSA DE SUPERVIVENCIA RAM (Interna / Externa): evitar colapso OOM del kernel Linux
      const isEmergencyRam =
        memSnap.availableMb < 190 || memSnap.usagePercent >= 93;
      const isExtremeRam =
        memSnap.availableMb < 130 || memSnap.usagePercent >= 96;

      if (isEmergencyRam && nowMs - this.lastRamRescueMs > 18_000) {
        this.lastRamRescueMs = nowMs;
        const projects = await projectsFacadeUseCase.listProjects();
        const candidates = projects
          .flatMap((p) =>
            p.containers.map((c) => ({
              ...c,
              projectName: p.name,
            }))
          )
          .filter(
            (c) =>
              c.state === 'running' &&
              !SACRED_CONTAINERS.has(c.name) &&
              c.role !== 'database' &&
              c.role !== 'proxy' &&
              c.memoryBytes >= 65 * 1024 * 1024
          )
          .sort((a, b) => b.memoryBytes - a.memoryBytes);

        const culprit = candidates[0];
        if (culprit) {
          const safeName = culprit.name.replace(/[^a-zA-Z0-9._-]/g, '');
          const memMb = Math.round(culprit.memoryBytes / (1024 * 1024));
          const actionCmd = isExtremeRam
            ? `docker stop -t 4 "${safeName}"`
            : `docker restart -t 4 "${safeName}"`;
          const actionLabel = isExtremeRam
            ? 'Detención de emergencia'
            : 'Reinicio liberador de RAM';

          await execAsync(actionCmd, { timeout: 15000 }).catch(() => null);
          const detail = `${actionLabel} sobre ${safeName} (${memMb} MB) con RAM al ${memSnap.usagePercent}% (${memSnap.availableMb} MB libres) para impedir caída del VPS.`;
          this.pushEvent({
            timestamp: new Date().toISOString(),
            type: 'RAM_RESCUE',
            target: safeName,
            detail,
          });
          await manageAuditLogsUseCase
            .recordAudit('AUTO_SHIELD_RAM_RESCUE', detail, '127.0.0.1', 'error')
            .catch(() => null);
        }
      }

      // 3. DEFENSA DE SUPERVIVENCIA CPU SOSTENIDA (Interna / Externa)
      if (host.cpu.usagePercent >= 88) {
        this.highCpuStreak += 1;
      } else {
        this.highCpuStreak = Math.max(0, this.highCpuStreak - 1);
      }

      if (this.highCpuStreak >= 3) {
        this.highCpuStreak = 0;
        const projects = await projectsFacadeUseCase.listProjects();
        const hostCores = Math.max(1, host.cpu.cores || 1);
        const safeCap = Math.max(0.35, Math.round(hostCores * 0.6 * 100) / 100);

        const cpuCulprit = projects
          .flatMap((p) =>
            p.containers.map((c) => ({
              ...c,
              projectName: p.name,
            }))
          )
          .filter(
            (c) =>
              c.state === 'running' &&
              !SACRED_CONTAINERS.has(c.name) &&
              c.role !== 'database' &&
              !this.throttledContainers.has(c.name) &&
              c.cpuPercent >= 55
          )
          .sort((a, b) => b.cpuPercent - a.cpuPercent)[0];

        if (cpuCulprit) {
          const reason = `CPU Host sostenida al ${host.cpu.usagePercent}% (contenedor en ${cpuCulprit.cpuPercent}%)`;
          await this.applyContainerCpuLimit(
            cpuCulprit.name,
            cpuCulprit.projectName,
            safeCap,
            180,
            reason
          ).catch(() => null);
          await manageAuditLogsUseCase
            .recordAudit(
              'AUTO_SHIELD_CPU_THROTTLE',
              `${cpuCulprit.name} limitado temporalmente a ${safeCap} vCPU (${reason})`,
              '127.0.0.1',
              'error'
            )
            .catch(() => null);
        }
      }

      // 4. DEFENSA EXTERNA AUTOMÁTICA: Bloquear IPs atacantes cuando hay presión alta en CPU o RAM
      // (Se omite durante builds/deploys activos lanzados por el administrador y jamás bloquea IPs autenticadas o con sesión SSH/túnel)
      if (
        !resourceGuardService.hasActiveOperations() &&
        (host.cpu.usagePercent >= 80 || memSnap.usagePercent >= 86) &&
        nowMs - this.lastExternalScanMs > 15_000
      ) {
        this.lastExternalScanMs = nowMs;
        const sshPeers = new Set<string>();
        try {
          const { stdout: ssOut } = await execAsync(
            `ss -tn state established '( sport = :22 or sport = :2224 )' 2>/dev/null || true`,
            { timeout: 3000 }
          );
          for (const line of ssOut.split('\n')) {
            const matches = line.match(
              /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g
            );
            if (matches && matches.length >= 2) {
              sshPeers.add(matches[1]);
            }
          }
        } catch {
          // ignore
        }

        const report = await inspectCpuUsageUseCase.execute('__host__');
        const alreadyBlocked = new Set(
          manageAuditLogsUseCase.getActiveBlockedIpList()
        );
        let newlyBlockedCount = 0;

        for (const item of report.activeIps) {
          if (
            alreadyBlocked.has(item.ip) ||
            sshPeers.has(item.ip) ||
            manageAuditLogsUseCase.isTrustedIp(item.ip)
          ) {
            continue;
          }
          const isAggressiveAttack =
            (item.classification === 'suspicious' && item.recentHits >= 12) ||
            item.activeSockets >= 25 ||
            item.recentHits >= 130;

          if (isAggressiveAttack) {
            const blockReason =
              item.reason ||
              `Inundación detectada (${item.activeSockets} sockets / ${item.recentHits} hits con CPU ${host.cpu.usagePercent}%)`;
            manageAuditLogsUseCase.blockIp(item.ip, 1800, blockReason);
            newlyBlockedCount += 1;
            this.pushEvent({
              timestamp: new Date().toISOString(),
              type: 'EXTERNAL_IP_BLOCK',
              target: item.ip,
              detail: `IP bloqueada 30m en Caddy + Escudo: ${blockReason}`,
            });
            await manageAuditLogsUseCase
              .recordAudit(
                'AUTO_SHIELD_IP_BLOCK',
                `IP atacante bloqueada en borde: ${blockReason}`,
                item.ip,
                'error'
              )
              .catch(() => null);
          }
        }

        if (newlyBlockedCount > 0) {
          await domainsService.reloadCaddy().catch(() => null);
        }
      }
    } finally {
      this.runningTick = false;
    }
  }
}

export const serverSurvivalGuardianService = new ServerSurvivalGuardianService();
