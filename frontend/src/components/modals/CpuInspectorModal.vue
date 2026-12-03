<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import {
  apiFetch,
  copyText,
  hasPerm,
  panelStore,
  runProjectAction,
  showToast,
} from '../../composables/usePanelStore';
import { formatBytes } from '../../services/api';
import type {
  CpuInspectorReport,
  ServerGuardianStatus,
} from '../../types/panel';
import SearchableSelect from '../common/SearchableSelect.vue';

const loading = ref(false);
const autoRefresh = ref(true);
const report = ref<CpuInspectorReport | null>(null);
const guardian = ref<ServerGuardianStatus | null>(null);
const blockedIps = ref<string[]>([]);
const actionBusyKey = ref('');

let refreshTimer: ReturnType<typeof setInterval> | null = null;

const selectedTarget = computed({
  get: () => panelStore.modals.cpuInspector.projectName || '__host__',
  set: (v: string) => {
    panelStore.modals.cpuInspector.projectName = v || '__host__';
  },
});

const scopeOptions = computed(() => [
  {
    value: '__host__',
    label: 'Servidor Completo (Todos los Proyectos)',
    sublabel: `${panelStore.host.cpu.cores} vCPU · Carga total ${panelStore.host.cpu.usagePercent}%`,
    badge: 'HOST',
  },
  ...panelStore.projects.map((p) => ({
    value: p.name,
    label: p.name,
    sublabel: `${p.containers.filter((c) => c.state === 'running').length}/${p.containers.length} contenedores activos`,
    badge: `${(p.resources?.cpuPercent || 0).toFixed(1)}%`,
  })),
]);

const canDeploy = computed(() => hasPerm('projects', 'deploy'));

function isContainerThrottled(containerName: string): number | null {
  const found = guardian.value?.throttledContainers.find(
    (t) => t.containerName === containerName
  );
  return found ? found.cpusLimit : null;
}

function isIpBlocked(ip: string): boolean {
  return blockedIps.value.includes(ip);
}

async function fetchReport(silent = false): Promise<void> {
  if (!panelStore.modals.cpuInspector.open) return;
  if (!silent) loading.value = true;
  try {
    const target = selectedTarget.value || '__host__';
    const res = await apiFetch<{
      report: CpuInspectorReport;
      guardian: ServerGuardianStatus;
      blockedIps: string[];
    }>(`/api/projects/${encodeURIComponent(target)}/cpu-inspector`);
    report.value = res.report;
    guardian.value = res.guardian || null;
    blockedIps.value = res.blockedIps || [];
  } catch (err: any) {
    if (!silent) {
      showToast(`Error consultando inspector de CPU: ${err.message}`, true);
    }
  } finally {
    loading.value = false;
  }
}

async function toggleContainerThrottle(
  containerName: string,
  projectName: string
): Promise<void> {
  const currentLimit = isContainerThrottled(containerName);
  const hostCores = Math.max(1, report.value?.hostCores || 1);
  const nextCpus =
    currentLimit !== null
      ? 0
      : Math.max(0.4, Math.round(hostCores * 0.55 * 100) / 100);

  actionBusyKey.value = `cpu:${containerName}`;
  try {
    await apiFetch(
      `/api/projects/${encodeURIComponent(projectName)}/containers/${encodeURIComponent(containerName)}/cpu-limit`,
      {
        method: 'POST',
        body: JSON.stringify({
          cpus: nextCpus,
          durationSec: 600,
        }),
      }
    );
    showToast(
      nextCpus > 0
        ? `Contenedor ${containerName} limitado a ${nextCpus} vCPU (10 min).`
        : `Cuota de CPU normal restaurada en ${containerName}.`
    );
    await fetchReport(true);
  } catch (err: any) {
    showToast(`Error ajustando CPU: ${err.message}`, true);
  } finally {
    actionBusyKey.value = '';
  }
}

async function toggleBlockIp(ip: string, reason?: string): Promise<void> {
  actionBusyKey.value = `ip:${ip}`;
  try {
    if (isIpBlocked(ip)) {
      await apiFetch('/api/security/shield/unblock', {
        method: 'POST',
        body: JSON.stringify({ ip }),
      });
      showToast(`IP ${ip} desbloqueada en Escudo y Caddy.`);
    } else {
      await apiFetch('/api/security/shield/block', {
        method: 'POST',
        body: JSON.stringify({
          ip,
          durationSec: 3600,
          reason: reason || 'Bloqueada manualmente desde Inspector de CPU',
        }),
      });
      showToast(`IP ${ip} bloqueada por 1 hora en Escudo y Proxy Caddy.`);
    }
    await fetchReport(true);
  } catch (err: any) {
    showToast(`No se pudo actualizar bloqueo de IP: ${err.message}`, true);
  } finally {
    actionBusyKey.value = '';
  }
}

function startPolling(): void {
  stopPolling();
  refreshTimer = setInterval(() => {
    if (panelStore.modals.cpuInspector.open && autoRefresh.value) {
      fetchReport(true);
    }
  }, 4500);
}

function stopPolling(): void {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

function close(): void {
  panelStore.modals.cpuInspector.open = false;
  stopPolling();
}

watch(
  () => panelStore.modals.cpuInspector.open,
  (isOpen) => {
    if (isOpen) {
      fetchReport(false);
      startPolling();
    } else {
      stopPolling();
    }
  }
);

watch(selectedTarget, () => {
  if (panelStore.modals.cpuInspector.open) {
    fetchReport(false);
  }
});

onBeforeUnmount(() => {
  stopPolling();
});
</script>

<template>
  <div
    v-if="panelStore.modals.cpuInspector.open"
    class="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4"
    @click.self="close"
  >
    <div
      class="bg-slate-900 border border-slate-700 rounded-2xl w-full max-w-5xl max-h-[92vh] flex flex-col shadow-2xl overflow-hidden"
    >
      <!-- Header -->
      <div
        class="px-5 py-3.5 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3 bg-slate-950/60"
      >
        <div class="flex items-center gap-3">
          <div
            class="w-9 h-9 rounded-xl bg-indigo-500/15 text-indigo-400 border border-indigo-500/30 flex items-center justify-center shrink-0"
          >
            <i class="fa-solid fa-microchip text-sm"></i>
          </div>
          <div>
            <h3 class="text-sm font-bold text-white flex items-center gap-2">
              <span>Inspector en Vivo de CPU, Procesos e IPs</span>
              <span
                class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30"
              >
                GUARDIÁN 24/7 ACTIVO
              </span>
            </h3>
            <p class="text-[11px] text-slate-400">
              Identifica qué contenedor, proceso interno o IP externa está consumiendo CPU o RAM ahora mismo.
            </p>
          </div>
        </div>

        <div class="flex items-center gap-2">
          <button
            type="button"
            @click="autoRefresh = !autoRefresh"
            class="px-2.5 py-1.5 rounded-xl border text-[11px] font-semibold transition flex items-center gap-1.5"
            :class="
              autoRefresh
                ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                : 'bg-slate-800 border-slate-700 text-slate-400'
            "
          >
            <span
              class="w-1.5 h-1.5 rounded-full"
              :class="autoRefresh ? 'bg-emerald-400 animate-pulse' : 'bg-slate-500'"
            ></span>
            <span>{{ autoRefresh ? 'En Vivo (4.5s)' : 'Pausado' }}</span>
          </button>

          <button
            type="button"
            @click="fetchReport(false)"
            :disabled="loading"
            class="px-2.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-semibold flex items-center gap-1.5"
          >
            <i class="fa-solid fa-rotate" :class="{ 'fa-spin': loading }"></i>
            <span>Refrescar</span>
          </button>

          <button
            type="button"
            @click="close"
            class="w-8 h-8 rounded-xl hover:bg-slate-800 text-slate-400 hover:text-white flex items-center justify-center"
          >
            <i class="fa-solid fa-xmark"></i>
          </button>
        </div>
      </div>

      <!-- Body -->
      <div class="p-4 sm:p-5 overflow-y-auto space-y-4 text-xs scrollbar-thin">
        <!-- Selector de Alcance + KPIs -->
        <div class="grid grid-cols-1 lg:grid-cols-12 gap-3 items-center">
          <div class="lg:col-span-5">
            <label class="block text-[11px] font-semibold text-slate-400 mb-1">
              Alcance Inspeccionado
            </label>
            <SearchableSelect
              v-model="selectedTarget"
              :options="scopeOptions"
              placeholder="Seleccionar proyecto o servidor..."
              search-placeholder="Buscar proyecto..."
            />
          </div>

          <div
            v-if="report"
            class="lg:col-span-7 grid grid-cols-3 gap-2.5"
          >
            <div class="bg-slate-950/90 border border-slate-800 rounded-xl p-3">
              <div class="text-[10px] text-slate-400 font-semibold">
                CPU del Alcance
              </div>
              <div class="text-lg font-mono font-extrabold text-indigo-400 mt-0.5">
                {{ report.scopeCpuPercent.toFixed(1) }}%
              </div>
              <div class="text-[10px] text-slate-500">
                Equivale a {{ report.normalizedHostSharePercent }}% de {{ report.hostCores }} vCPU
              </div>
            </div>

            <div class="bg-slate-950/90 border border-slate-800 rounded-xl p-3">
              <div class="text-[10px] text-slate-400 font-semibold">
                CPU Global Servidor
              </div>
              <div
                class="text-lg font-mono font-extrabold mt-0.5"
                :class="
                  report.hostCpuPercent >= 80
                    ? 'text-rose-400'
                    : report.hostCpuPercent >= 55
                      ? 'text-amber-400'
                      : 'text-emerald-400'
                "
              >
                {{ report.hostCpuPercent }}%
              </div>
              <div class="text-[10px] text-slate-500">
                {{ report.hostCores }} núcleos activos
              </div>
            </div>

            <div class="bg-slate-950/90 border border-slate-800 rounded-xl p-3">
              <div class="text-[10px] text-slate-400 font-semibold">
                RAM del Alcance
              </div>
              <div class="text-lg font-mono font-extrabold text-emerald-400 mt-0.5">
                {{ formatBytes(report.scopeMemoryBytes) }}
              </div>
              <div class="text-[10px] text-slate-500">
                {{ blockedIps.length }} IP(s) bloqueadas en borde
              </div>
            </div>
          </div>
        </div>

        <!-- Intervenciones recientes del Guardián Autónomo 24/7 -->
        <div
          v-if="guardian && guardian.recentEvents.length > 0"
          class="bg-amber-500/10 border border-amber-500/30 rounded-xl p-3 space-y-1.5"
        >
          <div class="font-bold text-amber-300 text-[11px] flex items-center gap-1.5">
            <i class="fa-solid fa-shield-heart"></i>
            <span>Intervenciones Recientes del Guardián 24/7 Anti-Caída</span>
          </div>
          <div
            v-for="(ev, idx) in guardian.recentEvents.slice(0, 3)"
            :key="idx"
            class="text-[11px] text-slate-200 font-mono flex flex-wrap justify-between gap-2"
          >
            <span>[{{ ev.type }}] {{ ev.detail }}</span>
            <span class="text-slate-400">{{ new Date(ev.timestamp).toLocaleTimeString() }}</span>
          </div>
        </div>

        <div
          v-if="loading && !report"
          class="py-12 text-center text-slate-400"
        >
          <i class="fa-solid fa-circle-notch fa-spin text-indigo-400 text-xl mb-2"></i>
          <div>Inspeccionando contenedores, procesos y conexiones de red...</div>
        </div>

        <template v-else-if="report">
          <!-- 1. DESGLOSE POR CONTENEDOR -->
          <div class="bg-slate-950/80 border border-slate-800 rounded-2xl p-4 space-y-3">
            <div class="flex items-center justify-between">
              <h4 class="font-bold text-white text-xs flex items-center gap-2">
                <i class="fa-brands fa-docker text-sky-400"></i>
                <span>1. Consumo por Contenedor ({{ report.containers.length }})</span>
              </h4>
              <span class="text-[10px] text-slate-400">
                Ordenado por mayor uso de CPU
              </span>
            </div>

            <div
              v-if="report.containers.length === 0"
              class="text-slate-500 py-2"
            >
              No hay contenedores registrados en este alcance.
            </div>

            <div v-else class="space-y-2 max-h-56 overflow-y-auto pr-1 scrollbar-thin">
              <div
                v-for="c in report.containers"
                :key="c.id"
                class="bg-slate-900 border border-slate-800 rounded-xl p-2.5 flex flex-wrap items-center justify-between gap-3"
              >
                <div class="min-w-0 flex-1 space-y-1">
                  <div class="flex items-center gap-2 flex-wrap">
                    <span
                      class="w-2 h-2 rounded-full shrink-0"
                      :class="c.state === 'running' ? 'bg-emerald-400' : 'bg-rose-500'"
                    ></span>
                    <span class="font-mono font-bold text-white truncate">
                      {{ c.name }}
                    </span>
                    <span class="px-1.5 py-0.5 rounded bg-slate-950 border border-slate-800 text-[10px] text-slate-400">
                      {{ c.projectName }} · {{ c.role }}
                    </span>
                    <span
                      v-if="isContainerThrottled(c.name) !== null"
                      class="px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/30 text-[10px] font-bold"
                    >
                      Limitado a {{ isContainerThrottled(c.name) }} vCPU
                    </span>
                  </div>

                  <div class="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
                    <div
                      class="h-full rounded-full transition-all duration-300"
                      :class="
                        c.hostSharePercent >= 50
                          ? 'bg-rose-500'
                          : c.hostSharePercent >= 25
                            ? 'bg-amber-500'
                            : 'bg-indigo-500'
                      "
                      :style="{ width: `${Math.min(100, Math.max(3, c.hostSharePercent))}%` }"
                    ></div>
                  </div>
                </div>

                <div class="flex items-center gap-2.5 shrink-0">
                  <div class="text-right font-mono">
                    <div class="font-bold text-indigo-300">
                      {{ c.cpuPercent.toFixed(1) }}% CPU
                    </div>
                    <div class="text-[10px] text-slate-400">
                      {{ formatBytes(c.memoryBytes) }} RAM
                    </div>
                  </div>

                  <div v-if="canDeploy && c.state === 'running'" class="flex items-center gap-1">
                    <button
                      type="button"
                      :disabled="actionBusyKey === `cpu:${c.name}`"
                      @click="toggleContainerThrottle(c.name, c.projectName)"
                      class="px-2.5 py-1 rounded-lg border text-[10px] font-semibold transition"
                      :class="
                        isContainerThrottled(c.name) !== null
                          ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                          : 'bg-amber-500/15 border-amber-500/30 text-amber-300 hover:bg-amber-500/25'
                      "
                      title="Limita en caliente los vCPU de este contenedor con docker update para impedir que congele el servidor"
                    >
                      {{
                        isContainerThrottled(c.name) !== null
                          ? 'Quitar Límite'
                          : 'Limitar CPU'
                      }}
                    </button>
                    <button
                      type="button"
                      @click="runProjectAction(c.projectName, 'restart', { containerName: c.name })"
                      class="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-[10px] font-semibold"
                      title="Reiniciar contenedor"
                    >
                      <i class="fa-solid fa-rotate-right"></i>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- 2. PROCESOS INTERNOS EN EJECUCIÓN (DOCKER TOP) -->
          <div class="bg-slate-950/80 border border-slate-800 rounded-2xl p-4 space-y-3">
            <div class="flex items-center justify-between">
              <h4 class="font-bold text-white text-xs flex items-center gap-2">
                <i class="fa-solid fa-terminal text-emerald-400"></i>
                <span>2. Procesos Internos Activos ({{ report.processes.length }})</span>
              </h4>
              <span class="text-[10px] text-slate-400">
                Extraído vía <code>docker top</code>
              </span>
            </div>

            <div
              v-if="report.processes.length === 0"
              class="text-slate-500 py-2"
            >
              Sin procesos activos reportados en este momento.
            </div>

            <div v-else class="overflow-x-auto max-h-60 scrollbar-thin">
              <table class="w-full text-left border-collapse">
                <thead>
                  <tr class="border-b border-slate-800 text-[10px] uppercase text-slate-400">
                    <th class="py-1.5 pr-3">Contenedor</th>
                    <th class="py-1.5 pr-3">PID</th>
                    <th class="py-1.5 pr-3">%CPU</th>
                    <th class="py-1.5 pr-3">%RAM</th>
                    <th class="py-1.5 pr-3">Tiempo</th>
                    <th class="py-1.5">Proceso / Comando</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-800/60 font-mono text-[11px]">
                  <tr
                    v-for="(proc, idx) in report.processes"
                    :key="`${proc.containerName}-${proc.pid}-${idx}`"
                    class="hover:bg-slate-900/70"
                  >
                    <td class="py-1.5 pr-3 text-indigo-300 whitespace-nowrap">
                      {{ proc.containerName }}
                    </td>
                    <td class="py-1.5 pr-3 text-slate-400 whitespace-nowrap">
                      {{ proc.pid }}
                    </td>
                    <td
                      class="py-1.5 pr-3 font-bold whitespace-nowrap"
                      :class="
                        proc.cpuPercent >= 30
                          ? 'text-rose-400'
                          : proc.cpuPercent >= 10
                            ? 'text-amber-300'
                            : 'text-emerald-300'
                      "
                    >
                      {{ proc.cpuPercent.toFixed(1) }}%
                    </td>
                    <td class="py-1.5 pr-3 text-slate-300 whitespace-nowrap">
                      {{ proc.memPercent.toFixed(1) }}%
                    </td>
                    <td class="py-1.5 pr-3 text-slate-400 whitespace-nowrap">
                      {{ proc.elapsed }}
                    </td>
                    <td class="py-1.5 text-slate-200 break-all">
                      {{ proc.command }}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <!-- 3. IPs CONECTADAS Y PETICIONES RECIENTES -->
          <div class="bg-slate-950/80 border border-slate-800 rounded-2xl p-4 space-y-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h4 class="font-bold text-white text-xs flex items-center gap-2">
                <i class="fa-solid fa-network-wired text-violet-400"></i>
                <span>3. IPs Externas Conectadas &amp; Tráfico Reciente ({{ report.activeIps.length }})</span>
              </h4>
              <span class="text-[10px] text-slate-400">
                Sockets TCP activos + logs recientes de Caddy y contenedores
              </span>
            </div>

            <div
              v-if="report.activeIps.length === 0"
              class="text-slate-500 py-2"
            >
              No se detectan IPs públicas externas golpeando este alcance en los últimos minutos.
            </div>

            <div v-else class="space-y-2 max-h-60 overflow-y-auto pr-1 scrollbar-thin">
              <div
                v-for="item in report.activeIps"
                :key="item.ip"
                class="bg-slate-900 border border-slate-800 rounded-xl p-2.5 flex flex-wrap items-center justify-between gap-3"
              >
                <div class="min-w-0 flex-1 space-y-1">
                  <div class="flex items-center gap-2 flex-wrap">
                    <button
                      type="button"
                      @click="copyText(item.ip, `IP ${item.ip} copiada`)"
                      class="font-mono font-bold text-white hover:text-indigo-400 flex items-center gap-1"
                    >
                      <span>{{ item.ip }}</span>
                      <i class="fa-regular fa-copy text-[10px] text-slate-500"></i>
                    </button>

                    <span
                      class="px-2 py-0.5 rounded-full text-[9px] font-bold border"
                      :class="
                        isIpBlocked(item.ip)
                          ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
                          : item.classification === 'suspicious'
                            ? 'bg-rose-500/15 text-rose-400 border-rose-500/30'
                            : item.classification === 'elevated'
                              ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                              : 'bg-emerald-500/10 text-emerald-400 border-emerald-500/25'
                      "
                    >
                      {{
                        isIpBlocked(item.ip)
                          ? 'BLOQUEADA EN BORDE'
                          : item.classification === 'suspicious'
                            ? 'ESCANEO / SOSPECHOSA'
                            : item.classification === 'elevated'
                              ? 'TRÁFICO ALTO'
                              : 'NORMAL'
                      }}
                    </span>

                    <span class="text-[11px] font-mono text-slate-400">
                      {{ item.activeSockets }} socket(s) · {{ item.recentHits }} petición(es)
                    </span>
                  </div>

                  <div
                    v-if="item.reason"
                    class="text-[10px] text-amber-300"
                  >
                    {{ item.reason }}
                  </div>

                  <div
                    v-if="item.sampleTargets.length > 0"
                    class="flex flex-wrap gap-1"
                  >
                    <span
                      v-for="t in item.sampleTargets"
                      :key="t"
                      class="px-1.5 py-0.5 rounded bg-slate-950 border border-slate-800 text-[10px] font-mono text-slate-400"
                    >
                      {{ t }}
                    </span>
                  </div>
                </div>

                <button
                  type="button"
                  :disabled="actionBusyKey === `ip:${item.ip}`"
                  @click="toggleBlockIp(item.ip, item.reason)"
                  class="px-3 py-1.5 rounded-xl text-[11px] font-semibold transition flex items-center gap-1.5 shrink-0 border"
                  :class="
                    isIpBlocked(item.ip)
                      ? 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-200'
                      : 'bg-rose-500/15 hover:bg-rose-500/25 border-rose-500/30 text-rose-300'
                  "
                >
                  <i
                    class="fa-solid"
                    :class="isIpBlocked(item.ip) ? 'fa-unlock' : 'fa-ban'"
                  ></i>
                  <span>{{ isIpBlocked(item.ip) ? 'Desbloquear' : 'Bloquear IP' }}</span>
                </button>
              </div>
            </div>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>
