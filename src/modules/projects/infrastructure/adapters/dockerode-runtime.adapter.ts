import Docker from 'dockerode';
import { exec } from 'child_process';
import { promisify } from 'util';
import {
  ContainerRuntimePort,
  InspectedContainerConfig,
  LiveContainerMetrics,
} from '../../application/ports/container-runtime.port';
import { ContainerStatInfo } from '../../domain/entities/project.entity';

const execAsync = promisify(exec);

export class DockerodeRuntimeAdapter implements ContainerRuntimePort {
  private docker: Docker;
  private liveStatsCache = new Map<string, LiveContainerMetrics>();
  private prevCpuSamples = new Map<
    string,
    { totalUsage: number; systemUsage: number; sampledAt: number }
  >();
  private lastStatsRequestedAt = Date.now();
  private isRefreshingStats = false;
  private dbInspectCache = new Map<
    string,
    InspectedContainerConfig & { expiresAt: number }
  >();

  constructor() {
    this.docker = new Docker({
      socketPath: process.env.DOCKER_SOCKET || '/var/run/docker.sock',
    });

    setTimeout(() => {
      this.triggerBackgroundStatsRefresh();
    }, 300).unref();
    setInterval(() => {
      // Pausar muestreo de Docker automáticamente si no hay clientes activos consultando métricas
      if (Date.now() - this.lastStatsRequestedAt > 15_000) {
        return;
      }
      this.triggerBackgroundStatsRefresh();
    }, 4000).unref();
  }

  invalidateCache(): void {
    this.dbInspectCache.clear();
  }

  async listAllContainers(): Promise<Docker.ContainerInfo[]> {
    return this.docker.listContainers({ all: true });
  }

  detectRole(serviceName: string, image: string): ContainerStatInfo['role'] {
    const s = `${serviceName} ${image}`.toLowerCase();
    if (
      s.includes('mysql') ||
      s.includes('mariadb') ||
      s.includes('postgres') ||
      s.includes('mongo') ||
      s.includes('redis') ||
      serviceName === 'db'
    ) {
      return 'database';
    }
    if (s.includes('caddy') || s.includes('nginx-proxy') || s.includes('traefik')) {
      return 'proxy';
    }
    if (
      s.includes('front') ||
      s.includes('react') ||
      s.includes('vue') ||
      s.includes('next') ||
      s.includes('vite') ||
      s.includes('angular')
    ) {
      return 'frontend';
    }
    return 'backend';
  }

  private async fetchContainerLiveStatsFromDocker(
    containerId: string
  ): Promise<LiveContainerMetrics> {
    try {
      const container = this.docker.getContainer(containerId);
      // one-shot=true evita que dockerd mantenga 1s de bloqueo de cgroups por contenedor
      const stats: any = await (container as any).stats({
        stream: false,
        'one-shot': true,
      });

      const currentTotal = Number(stats?.cpu_stats?.cpu_usage?.total_usage || 0);
      const currentSystem = Number(stats?.cpu_stats?.system_cpu_usage || 0);
      const onlineCpus =
        stats?.cpu_stats?.online_cpus ||
        stats?.cpu_stats?.cpu_usage?.percpu_usage?.length ||
        1;

      const prev = this.prevCpuSamples.get(containerId);
      let cpuDelta = 0;
      let systemDelta = 0;

      if (prev && currentSystem > prev.systemUsage && currentTotal >= prev.totalUsage) {
        cpuDelta = currentTotal - prev.totalUsage;
        systemDelta = currentSystem - prev.systemUsage;
      } else {
        cpuDelta =
          currentTotal - Number(stats?.precpu_stats?.cpu_usage?.total_usage || 0);
        systemDelta =
          currentSystem - Number(stats?.precpu_stats?.system_cpu_usage || 0);
      }

      if (currentSystem > 0) {
        this.prevCpuSamples.set(containerId, {
          totalUsage: currentTotal,
          systemUsage: currentSystem,
          sampledAt: Date.now(),
        });
      }

      let cpuPercent = 0;
      if (systemDelta > 0 && cpuDelta > 0) {
        cpuPercent =
          Math.round(((cpuDelta / systemDelta) * onlineCpus * 100) * 10) / 10;
      }

      const memUsage = stats?.memory_stats?.usage || 0;
      const memCache =
        stats?.memory_stats?.stats?.inactive_file ||
        stats?.memory_stats?.stats?.cache ||
        0;
      const actualMem = Math.max(0, memUsage - memCache);
      const memLimit = stats?.memory_stats?.limit || 0;
      const memPercent =
        memLimit > 0 ? Math.round(((actualMem / memLimit) * 100) * 10) / 10 : 0;

      return {
        cpuPercent,
        memoryBytes: actualMem,
        memoryLimitBytes: memLimit,
        memoryPercent: memPercent,
      };
    } catch {
      return {
        cpuPercent: 0,
        memoryBytes: 0,
        memoryLimitBytes: 0,
        memoryPercent: 0,
      };
    }
  }

  private triggerBackgroundStatsRefresh(): void {
    if (this.isRefreshingStats) return;
    this.isRefreshingStats = true;
    this.docker
      .listContainers({ all: false })
      .then(async (runningContainers) => {
        const runningIds = new Set<string>();
        const batchSize = 5;
        for (let i = 0; i < runningContainers.length; i += batchSize) {
          const slice = runningContainers.slice(i, i + batchSize);
          await Promise.all(
            slice.map(async (c) => {
              runningIds.add(c.Id);
              const stats = await this.fetchContainerLiveStatsFromDocker(c.Id);
              this.liveStatsCache.set(c.Id, stats);
            })
          );
        }
        for (const id of this.liveStatsCache.keys()) {
          if (!runningIds.has(id)) {
            this.liveStatsCache.delete(id);
            this.prevCpuSamples.delete(id);
          }
        }
      })
      .catch(() => null)
      .finally(() => {
        this.isRefreshingStats = false;
      });
  }

  getContainerLiveStats(
    containerId: string,
    isRunning: boolean
  ): LiveContainerMetrics {
    this.lastStatsRequestedAt = Date.now();
    if (!isRunning) {
      return {
        cpuPercent: 0,
        memoryBytes: 0,
        memoryLimitBytes: 0,
        memoryPercent: 0,
      };
    }
    const cached = this.liveStatsCache.get(containerId);
    if (cached) {
      return cached;
    }
    this.triggerBackgroundStatsRefresh();
    return {
      cpuPercent: 0,
      memoryBytes: 0,
      memoryLimitBytes: 0,
      memoryPercent: 0,
    };
  }

  async inspectContainerConfig(
    containerId: string
  ): Promise<InspectedContainerConfig> {
    const now = Date.now();
    const cached = this.dbInspectCache.get(containerId);
    if (cached && cached.expiresAt > now) {
      return {
        env: cached.env,
        externalPort: cached.externalPort,
        internalPort: cached.internalPort,
      };
    }

    const env: Record<string, string> = {};
    let externalPort = '';
    let internalPort = '3306';

    try {
      const inspectData = await this.docker.getContainer(containerId).inspect();
      const imgLower = String(inspectData.Config?.Image || '').toLowerCase();
      if (imgLower.includes('postgres')) {
        internalPort = '5432';
      } else if (imgLower.includes('mongo')) {
        internalPort = '27017';
      } else if (imgLower.includes('redis')) {
        internalPort = '6379';
      }

      for (const e of inspectData.Config?.Env || []) {
        const idx = e.indexOf('=');
        if (idx > 0) {
          env[e.slice(0, idx)] = e.slice(idx + 1);
        }
      }

      const exposedPorts = inspectData.Config?.ExposedPorts || {};
      for (const exposedKey of Object.keys(exposedPorts)) {
        const expP = exposedKey.split('/')[0];
        if (expP && /^\d+$/.test(expP)) {
          internalPort = expP;
          break;
        }
      }

      const ports = inspectData.NetworkSettings?.Ports || {};
      for (const [internalKey, bindings] of Object.entries(ports)) {
        const intP = internalKey.split('/')[0];
        if (intP && /^\d+$/.test(intP)) {
          internalPort = intP;
        }
        if (
          Array.isArray(bindings) &&
          bindings.length > 0 &&
          bindings[0].HostPort
        ) {
          externalPort = bindings[0].HostPort;
          if (intP) internalPort = intP;
        }
      }
      this.dbInspectCache.set(containerId, {
        env,
        externalPort,
        internalPort,
        expiresAt: now + 30_000,
      });
    } catch {
      // Fallback
    }

    return { env, externalPort, internalPort };
  }

  async ensureAlpanelContainerNames(): Promise<void> {
    const renames: Array<[string, string]> = [
      ['sm_panel_db', 'alpanel_db'],
      ['sm_panel_caddy', 'alpanel_caddy'],
      ['sm_server_panel', 'alpanel_server'],
    ];
    for (const [oldName, newName] of renames) {
      try {
        await execAsync(`docker rename ${oldName} ${newName} 2>/dev/null || true`);
      } catch {
        // Ignorar si ya tiene el nombre nuevo
      }
    }
  }
}

export const dockerodeRuntimeAdapter = new DockerodeRuntimeAdapter();
