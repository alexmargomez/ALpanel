import fs from 'fs';
import path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import { ProjectInfo } from '../../domain/entities/project.entity';
import { ProjectNameVO } from '../../domain/value-objects/project-name.vo';
import { InsufficientServerMemoryException } from '../../domain/exceptions/project.exception';
import { ContainerRuntimePort } from '../ports/container-runtime.port';

import { domainsService } from '../../../domains/application/use-cases/manage-domains.use-case';
import { manageProjectMicroservicesUseCase } from './manage-project-microservices.use-case';
import { resourceGuardService } from '../../../../shared/infrastructure/services/resource-guard.service';
import { taskTelemetryService } from '../../../../shared/infrastructure/services/task-telemetry.service';

const execAsync = promisify(exec);

export const PROTECTED_PANEL_CONTAINERS = new Set([
  'alpanel_server',
  'alpanel_db',
  'alpanel_caddy',
  'sm_server_panel',
  'sm_panel_caddy',
  'panel_db',
]);

export function getCleanComposeEnv(projectDir: string): NodeJS.ProcessEnv {
  const cleanProjectName = path
    .basename(projectDir)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');
  return {
    PATH:
      process.env.PATH ||
      '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: process.env.HOME || '/root',
    USER: process.env.USER || 'root',
    DOCKER_HOST: process.env.DOCKER_HOST || '',
    COMPOSE_PROJECT_NAME: cleanProjectName || 'app',
    COMPOSE_BAKE: 'false',
    COMPOSE_PARALLEL_LIMIT: '1',
    GOMAXPROCS: '2',
  };
}

export function extractComposeContainerNames(projectDir: string): string[] {
  const names = new Set<string>();
  for (const file of ['docker-compose.yml', 'docker-compose.yaml']) {
    const composePath = path.join(projectDir, file);
    if (!fs.existsSync(composePath)) continue;
    try {
      const content = fs.readFileSync(composePath, 'utf-8');
      const regex =
        /^\s*container_name\s*:\s*['"]?([a-zA-Z0-9._-]+)['"]?\s*$/gm;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(content)) !== null) {
        const cName = match[1].trim();
        if (cName && !PROTECTED_PANEL_CONTAINERS.has(cName)) {
          names.add(cName);
        }
      }
    } catch {
      // ignore read errors
    }
  }
  return Array.from(names);
}

export function isDatabaseContainerName(name: string): boolean {
  return /\b(db|mariadb|mysql|postgres|postgresql|mongo)\b|[_-](db|mariadb|mysql|postgres)/i.test(
    name
  );
}

async function resolveExistingDbComposeProject(
  projectDir: string
): Promise<string | null> {
  const dbCandidates = extractComposeContainerNames(projectDir).filter((c) =>
    isDatabaseContainerName(c)
  );
  for (const dbName of dbCandidates) {
    try {
      const { stdout } = await execAsync(
        `docker inspect "${dbName}" --format '{{index .Config.Labels "com.docker.compose.project"}}'`,
        { timeout: 5000 }
      );
      const proj = (stdout || '').trim();
      if (proj) return proj;
    } catch {
      // Container does not exist yet
    }
  }
  return null;
}

async function reconcileProjectComposeContainers(
  projectDir: string,
  expectedComposeProject: string
): Promise<void> {
  const candidateNames = new Set<string>(
    extractComposeContainerNames(projectDir)
  );

  try {
    const { stdout } = await execAsync(
      `docker ps -a --filter "label=com.docker.compose.project.working_dir=${projectDir}" --format "{{.Names}}"`,
      { timeout: 10000 }
    );
    for (const line of stdout.split('\n')) {
      const name = line.trim();
      if (name && !PROTECTED_PANEL_CONTAINERS.has(name)) {
        candidateNames.add(name);
      }
    }
  } catch {
    // ignore
  }

  for (const containerName of candidateNames) {
    // Limpiar contenedores temporales <12-hex>_<nombre> dejados por un --force-recreate interrumpido
    if (/^[0-9a-f]{12}_/i.test(containerName)) {
      await execAsync(`docker rm -f "${containerName}" 2>/dev/null || true`, {
        timeout: 15000,
      }).catch(() => null);
      continue;
    }

    // NUNCA detener ni eliminar contenedores de Base de Datos para preservar intactos los datos y el uptime
    if (isDatabaseContainerName(containerName)) {
      continue;
    }

    try {
      const { stdout } = await execAsync(
        `docker inspect "${containerName}" --format '{{index .Config.Labels "com.docker.compose.project"}}||{{.Config.Image}}||{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}},{{end}}{{end}}'`,
        { timeout: 10000 }
      );
      const [currentProjectRaw] = stdout.trim().split('||');
      const currentProject = (currentProjectRaw || '').trim();

      if (currentProject && currentProject !== expectedComposeProject) {
        await execAsync(`docker rm -f "${containerName}" 2>/dev/null || true`, {
          timeout: 15000,
        }).catch(() => null);
      }
    } catch {
      // Container does not exist yet
    }
  }
}

export function upsertEnvFileVariables(
  projectDir: string,
  updates: Record<string, string>
): boolean {
  const entries = Object.entries(updates).filter(
    ([k, v]) => Boolean(k) && Boolean(v)
  );
  if (entries.length === 0 || !fs.existsSync(projectDir)) return false;

  const envPath = path.join(projectDir, '.env');
  const examplePath = path.join(projectDir, '.env.example');
  let content = '';

  try {
    if (fs.existsSync(envPath)) {
      content = fs.readFileSync(envPath, 'utf-8');
    } else if (fs.existsSync(examplePath)) {
      content = fs.readFileSync(examplePath, 'utf-8');
    }
  } catch {
    return false;
  }

  let changed = false;
  for (const [key, val] of entries) {
    const lineRegex = new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`, 'm');
    const match = lineRegex.exec(content);
    if (match) {
      const currentVal = match[1].trim().replace(/^['"]|['"]$/g, '');
      if (currentVal !== val) {
        content = content.replace(lineRegex, `${key}=${val}`);
        changed = true;
      }
    } else {
      content = `${content.trimEnd()}\n${key}=${val}\n`;
      changed = true;
    }
  }

  if (updates.BACKEND_PORT) {
    const proxyRegex =
      /^(\s*VITE_BACKEND_PROXY\s*=\s*https?:\/\/[^:\s#]+):\d+(.*)$/m;
    if (proxyRegex.test(content)) {
      const replaced = content.replace(
        proxyRegex,
        `$1:${updates.BACKEND_PORT}$2`
      );
      if (replaced !== content) {
        content = replaced;
        changed = true;
      }
    }
  }

  if (changed || !fs.existsSync(envPath)) {
    try {
      fs.writeFileSync(
        envPath,
        content.endsWith('\n') ? content : `${content}\n`,
        { encoding: 'utf-8', mode: 0o600 }
      );
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function normalizeDomainRouteTargets<
  T extends {
    domain?: string;
    projectName?: string;
    frontendTarget?: string;
    backendTarget?: string;
    apiPathPrefix?: string;
  }
>(
  route: T,
  projectsRoot = process.env.PROJECTS_ROOT || '/opt/projects',
  panelSelfDir = process.env.PANEL_SELF_PATH || '/opt/alpanel'
): T {
  const copy = { ...route };
  const frontLower = (copy.frontendTarget || '').toLowerCase();
  const backLower = (copy.backendTarget || '').toLowerCase();

  // 1. Si se seleccionaron al revés (ej. backend en Frontend y frontend en Backend), intercambiarlos
  if (
    copy.frontendTarget &&
    copy.backendTarget &&
    !frontLower.includes('front') &&
    backLower.includes('front')
  ) {
    const tmp = copy.frontendTarget;
    copy.frontendTarget = copy.backendTarget;
    copy.backendTarget = tmp;
    copy.apiPathPrefix = copy.apiPathPrefix || '/api*';
  }

  // 2. Si el proyecto tiene contenedores separados de Frontend y Backend en docker-compose.yml,
  // pero la ruta quedó apuntando solo a uno de los dos (ej. cuando migró de monolito a separado), autocompletar ambos
  const projectName = (copy.projectName || '').trim();
  if (projectName && !ProjectNameVO.isSelfPanel(projectName, panelSelfDir)) {
    try {
      const projectDir = new ProjectNameVO(projectName).resolvePath(
        projectsRoot,
        panelSelfDir
      );
      if (fs.existsSync(projectDir)) {
        const msSummary =
          manageProjectMicroservicesUseCase.detectMicroservicesInDirectory(
            projectDir,
            []
          );
        if (!msSummary.isMicroservicesArchitecture) {
          const containerNames = extractComposeContainerNames(projectDir);
          const frontContainer = containerNames.find((c) =>
            c.toLowerCase().includes('front')
          );
          const backContainer = containerNames.find((c) => {
            const l = c.toLowerCase();
            return (
              !l.includes('front') &&
              !l.includes('db') &&
              !l.includes('mariadb') &&
              !l.includes('mysql') &&
              !l.includes('postgres') &&
              !l.includes('redis') &&
              !l.includes('caddy')
            );
          });

          if (frontContainer && backContainer) {
            const envMap = readEnvMap(projectDir);
            const frontPort = envMap.FRONTEND_PORT || '5174';
            const backPort = envMap.BACKEND_PORT || envMap.PORT || '8000';

            const currentFront = (copy.frontendTarget || '').trim();
            const currentBack = (copy.backendTarget || '').trim();

            if (!currentBack && currentFront.startsWith(`${backContainer}:`)) {
              copy.backendTarget = currentFront;
              copy.frontendTarget = `${frontContainer}:${frontPort}`;
              copy.apiPathPrefix = copy.apiPathPrefix || '/api*';
            } else if (
              !currentBack &&
              currentFront.startsWith(`${frontContainer}:`)
            ) {
              copy.backendTarget = `${backContainer}:${backPort}`;
              copy.apiPathPrefix = copy.apiPathPrefix || '/api*';
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }

  return copy;
}

export interface ComposeExternalPortMapping {
  varName: string;
  defaultHostPort: number;
  fixedInternalPort: string;
  containerName: string;
}

export interface ComposePortTopology {
  hasComposeContent: boolean;
  externalPortVars: ComposeExternalPortMapping[];
  fixedInternalPortsByContainer: Map<string, string[]>;
  dynamicInternalPortVars: Set<string>;
}

export function extractComposePortTopology(
  composeContent: string
): ComposePortTopology {
  const externalPortVars: ComposeExternalPortMapping[] = [];
  const fixedInternalPortsByContainer = new Map<string, string[]>();
  const dynamicInternalPortVars = new Set<string>();

  if (!composeContent || !composeContent.trim()) {
    return {
      hasComposeContent: false,
      externalPortVars,
      fixedInternalPortsByContainer,
      dynamicInternalPortVars,
    };
  }

  const registerFixedPort = (key: string, internalPort: string) => {
    const cleanKey = key.trim();
    if (!cleanKey) return;
    const list = fixedInternalPortsByContainer.get(cleanKey) || [];
    if (!list.includes(internalPort)) {
      list.push(internalPort);
      fixedInternalPortsByContainer.set(cleanKey, list);
    }
  };

  let inServices = false;
  let currentService = '';
  let currentContainer = '';
  const pendingFixedPorts: Array<{
    varName?: string;
    defaultHostPort?: number;
    fixedInternalPort: string;
  }> = [];

  const flushService = () => {
    if (!currentService) return;
    const effectiveContainer = currentContainer || currentService;
    for (const item of pendingFixedPorts) {
      registerFixedPort(effectiveContainer, item.fixedInternalPort);
      registerFixedPort(currentService, item.fixedInternalPort);
      if (item.varName && item.defaultHostPort) {
        externalPortVars.push({
          varName: item.varName,
          defaultHostPort: item.defaultHostPort,
          fixedInternalPort: item.fixedInternalPort,
          containerName: effectiveContainer,
        });
      }
    }
    pendingFixedPorts.length = 0;
    currentService = '';
    currentContainer = '';
  };

  for (const rawLine of composeContent.split('\n')) {
    const line = rawLine.replace(/\s+#.*$/, '');
    if (!line.trim()) continue;

    if (/^services\s*:\s*$/.test(line)) {
      inServices = true;
      continue;
    }
    if (inServices && /^[a-zA-Z0-9_-]+\s*:/.test(line)) {
      flushService();
      inServices = false;
      continue;
    }
    if (!inServices) continue;

    const svcMatch = /^ {2}([a-zA-Z0-9_.-]+)\s*:\s*$/.exec(line);
    if (svcMatch) {
      flushService();
      currentService = svcMatch[1];
      continue;
    }

    const cNameMatch = /^\s+container_name\s*:\s*['"]?([a-zA-Z0-9_.-]+)['"]?\s*$/.exec(
      line
    );
    if (cNameMatch && currentService) {
      currentContainer = cNameMatch[1];
      continue;
    }

    const portItemMatch = /^\s*-\s*['"]?([^'"]+)['"]?\s*$/.exec(line);
    if (!portItemMatch || !currentService) continue;
    const spec = portItemMatch[1].trim().replace(/\/(tcp|udp)$/i, '');

    const dynamicRight = /:\s*\$\{([A-Z0-9_]+)(?::-[^}]*)?\}\s*$/.exec(spec);
    if (dynamicRight) {
      dynamicInternalPortVars.add(dynamicRight[1]);
      continue;
    }

    const varHostFixedInternal =
      /(?:^|:)\$\{([A-Z0-9_]*PORT[A-Z0-9_]*)(?::-(\d+))?\}:(\d+)\s*$/.exec(spec);
    if (varHostFixedInternal) {
      const varName = varHostFixedInternal[1];
      const defaultPort =
        Number(varHostFixedInternal[2]) || Number(varHostFixedInternal[3]);
      pendingFixedPorts.push({
        varName,
        defaultHostPort: defaultPort,
        fixedInternalPort: varHostFixedInternal[3],
      });
      continue;
    }

    const literalFixedInternal = /(?:^|:)(\d+):(\d+)\s*$/.exec(spec);
    if (literalFixedInternal) {
      pendingFixedPorts.push({
        fixedInternalPort: literalFixedInternal[2],
      });
    }
  }
  flushService();

  return {
    hasComposeContent: true,
    externalPortVars,
    fixedInternalPortsByContainer,
    dynamicInternalPortVars,
  };
}

export function syncDomainRoutePortsToProjectEnv(
  route: {
    domain?: string;
    projectName?: string;
    frontendTarget?: string;
    backendTarget?: string;
    apiPathPrefix?: string;
  },
  projectsRoot = process.env.PROJECTS_ROOT || '/opt/projects',
  panelSelfDir = process.env.PANEL_SELF_PATH || '/opt/alpanel'
): Record<string, string> {
  const normalizedRoute = normalizeDomainRouteTargets(
    route,
    projectsRoot,
    panelSelfDir
  );
  const projectName = (normalizedRoute.projectName || '').trim();
  if (!projectName || ProjectNameVO.isSelfPanel(projectName, panelSelfDir)) {
    return {};
  }

  let projectDir = '';
  try {
    projectDir = new ProjectNameVO(projectName).resolvePath(
      projectsRoot,
      panelSelfDir
    );
  } catch {
    return {};
  }

  if (!fs.existsSync(projectDir)) return {};

  const extractPort = (target?: string): string | null => {
    const m = /:(\d+)\s*$/.exec((target || '').trim());
    return m ? m[1] : null;
  };

  const frontPort = extractPort(normalizedRoute.frontendTarget);
  const backPort = extractPort(normalizedRoute.backendTarget);
  const cleanDomain = (normalizedRoute.domain || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '');

  if (!frontPort && !backPort && !cleanDomain) return {};

  let combinedText = '';
  let composeOnlyText = '';
  for (const f of ['.env', '.env.example', 'docker-compose.yml', 'docker-compose.yaml']) {
    const p = path.join(projectDir, f);
    if (fs.existsSync(p)) {
      try {
        const fileText = fs.readFileSync(p, 'utf-8');
        combinedText += '\n' + fileText;
        if (f.startsWith('docker-compose.')) {
          composeOnlyText += '\n' + fileText;
        }
      } catch {
        // ignore
      }
    }
  }

  const topology = extractComposePortTopology(composeOnlyText);
  const extractHost = (target?: string): string =>
    (target || '').replace(/:\d+\s*$/, '').trim();
  const isFixedInternalContainer = (target?: string): boolean => {
    const host = extractHost(target);
    return Boolean(host && topology.fixedInternalPortsByContainer.has(host));
  };
  const canSyncDynamicVar = (varName: string): boolean =>
    !topology.hasComposeContent || topology.dynamicInternalPortVars.has(varName);

  const msSummary =
    manageProjectMicroservicesUseCase.detectMicroservicesInDirectory(
      projectDir,
      []
    );
  const envMap = readEnvMap(projectDir);
  const updates: Record<string, string> = {};

  // En clústeres de microservicios o contenedores con puerto interno fijo (ej. ${WEB_PORT:-8094}:8000)
  // NO sobrescribir PORT, BACKEND_PORT ni FRONTEND_PORT con el puerto interno del contenedor.
  if (!msSummary.isMicroservicesArchitecture) {
    const frontIsFixed = isFixedInternalContainer(normalizedRoute.frontendTarget);
    const backIsFixed = isFixedInternalContainer(normalizedRoute.backendTarget);

    if (frontPort && backPort) {
      if (!frontIsFixed && canSyncDynamicVar('FRONTEND_PORT')) {
        updates.FRONTEND_PORT = frontPort;
      }
      if (!backIsFixed && canSyncDynamicVar('BACKEND_PORT')) {
        updates.BACKEND_PORT = backPort;
      }
      if (!backIsFixed && /^\s*PORT\s*=/m.test(combinedText) && canSyncDynamicVar('PORT')) {
        updates.PORT = backPort;
      }
    } else if (frontPort && !backPort && !frontIsFixed) {
      const isFrontendContainer = (route.frontendTarget || '')
        .toLowerCase()
        .includes('front');
      if (isFrontendContainer) {
        if (canSyncDynamicVar('FRONTEND_PORT')) {
          updates.FRONTEND_PORT = frontPort;
        }
      } else {
        if (/\bBACKEND_PORT\b/.test(combinedText) && canSyncDynamicVar('BACKEND_PORT')) {
          updates.BACKEND_PORT = frontPort;
        }
        if (
          (/\bPORT\b/.test(combinedText) || !updates.BACKEND_PORT) &&
          canSyncDynamicVar('PORT')
        ) {
          updates.PORT = frontPort;
        }
      }
    } else if (backPort && !frontPort && !backIsFixed) {
      if (canSyncDynamicVar('BACKEND_PORT')) {
        updates.BACKEND_PORT = backPort;
      }
      if (/^\s*PORT\s*=/m.test(combinedText) && canSyncDynamicVar('PORT')) {
        updates.PORT = backPort;
      }
    }
  }

  if (cleanDomain) {
    if (/\bAPP_DOMAIN\b/.test(combinedText)) {
      updates.APP_DOMAIN = cleanDomain;
    }
    if (/\bCADDY_DOMAIN\b/.test(combinedText)) {
      updates.CADDY_DOMAIN = cleanDomain;
    }
    if (/\bAPP_URL\b/.test(combinedText)) {
      updates.APP_URL = `https://${cleanDomain}`;
    }
    if (/\bALLOWED_HOSTS\b/.test(combinedText)) {
      const currentHosts = (
        envMap.ALLOWED_HOSTS || 'localhost,127.0.0.1,backend'
      )
        .split(',')
        .map((h) => h.trim())
        .filter((h) => h && h !== 'tu_ip_o_dominio' && h !== 'tu_dominio');
      if (!currentHosts.includes(cleanDomain)) {
        currentHosts.push(cleanDomain);
      }
      updates.ALLOWED_HOSTS = currentHosts.join(',');
    }
    if (/\bCSRF_TRUSTED_ORIGINS\b/.test(combinedText)) {
      const currentOrigins = (
        envMap.CSRF_TRUSTED_ORIGINS || 'http://localhost,https://localhost'
      )
        .split(',')
        .map((o) => o.trim())
        .filter(
          (o) =>
            o &&
            o !== 'http://tu_dominio' &&
            o !== 'https://tu_dominio' &&
            o !== 'tu_dominio'
        );
      for (const origin of [`http://${cleanDomain}`, `https://${cleanDomain}`]) {
        if (!currentOrigins.includes(origin)) {
          currentOrigins.push(origin);
        }
      }
      updates.CSRF_TRUSTED_ORIGINS = currentOrigins.join(',');
    }
    if (/\bALLOWED_ORIGINS\b/.test(combinedText)) {
      const currentAllowed = (
        envMap.ALLOWED_ORIGINS || 'http://localhost:4000,http://localhost:5173'
      )
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean);
      for (const origin of [`https://${cleanDomain}`, `http://${cleanDomain}`]) {
        if (!currentAllowed.includes(origin)) {
          currentAllowed.push(origin);
        }
      }
      updates.ALLOWED_ORIGINS = currentAllowed.join(',');
    }
  }

  upsertEnvFileVariables(projectDir, updates);
  return updates;
}

function readEnvMap(projectDir: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const file of ['.env.example', '.env']) {
    const p = path.join(projectDir, file);
    if (!fs.existsSync(p)) continue;
    try {
      const lines = fs.readFileSync(p, 'utf-8').split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx > 0) {
          const k = trimmed.slice(0, eqIdx).trim();
          const v = trimmed
            .slice(eqIdx + 1)
            .trim()
            .replace(/^['"]|['"]$/g, '');
          map[k] = v;
        }
      }
    } catch {
      // ignore
    }
  }
  return map;
}

export async function autoAssignAndPersistProjectPorts(
  projectDir: string
): Promise<Record<string, string>> {
  if (!fs.existsSync(projectDir)) return {};
  const projectName = path.basename(projectDir);

  // 1. Sincronizar primero los puertos configurados en Dominios & SSL (si existe ruta para este proyecto)
  let domainSynced: Record<string, string> = {};
  try {
    const routes = await domainsService.listRoutes();
    const matchingRoute = routes.find(
      (r) => (r.projectName || '').toLowerCase() === projectName.toLowerCase()
    );
    if (matchingRoute) {
      domainSynced = syncDomainRoutePortsToProjectEnv(matchingRoute);
    }
  } catch {
    // ignore
  }

  // 2. Descubrir puertos host ocupados por OTROS proyectos
  const ownContainers = new Set<string>(extractComposeContainerNames(projectDir));
  const busyPorts = new Set<number>([3308, 9000, 80, 443]);

  try {
    const { stdout } = await execAsync(
      `docker ps --format "{{.Names}}||{{.Ports}}"`,
      { timeout: 10000 }
    );
    for (const line of stdout.split('\n')) {
      const [cNameRaw, portsRaw] = line.split('||');
      const cName = (cNameRaw || '').trim();
      if (!cName || ownContainers.has(cName)) continue;
      const portRegex = /:(\d+)->/g;
      let m: RegExpExecArray | null;
      while ((m = portRegex.exec(portsRaw || '')) !== null) {
        busyPorts.add(Number(m[1]));
      }
    }
  } catch {
    // ignore
  }

  // 3. Inspeccionar docker-compose.yml y .env para auto-asignar puerto DB (y evitar colisiones)
  let composeContent = '';
  let composePath = '';
  for (const file of ['docker-compose.yml', 'docker-compose.yaml']) {
    const p = path.join(projectDir, file);
    if (fs.existsSync(p)) {
      composePath = p;
      try {
        composeContent = fs.readFileSync(p, 'utf-8');
      } catch {
        // ignore
      }
      break;
    }
  }

  if (composeContent && composePath) {
    let composeModified = false;
    // Si tiene un puerto fijo "3307:3306" o "3306:3306" sin variable, parametrizarlo con DB_EXTERNAL_PORT
    const fixedMysqlPortRegex = /^(\s*-\s*['"]?)(\d{4})(:3306['"]?\s*)$/m;
    const fixedMatch = fixedMysqlPortRegex.exec(composeContent);
    if (fixedMatch) {
      composeContent = composeContent.replace(
        fixedMysqlPortRegex,
        `$1\${DB_EXTERNAL_PORT:-${fixedMatch[2]}}$3`
      );
      composeModified = true;
    }

    // Evitar "[Warning] Access denied for user 'root'@'localhost' (using password: NO)" en MariaDB 11.4+
    // cuando el healthcheck intenta `mariadb -u root -e` sin contraseña antes de `-p"$${MARIADB_ROOT_PASSWORD}"`
    const passwordlessFirstPattern =
      'mariadb -u root -e "$$SQL" 2>/dev/null || mariadb -u root -p"$${MARIADB_ROOT_PASSWORD}" -e "$$SQL" 2>/dev/null || mariadb -u root -p"$${MARIADB_PASSWORD}" -e "$$SQL" 2>/dev/null';
    const passwordFirstReplacement =
      'mariadb -u root -p"$${MARIADB_ROOT_PASSWORD}" -e "$$SQL" 2>/dev/null || mariadb -u root -p"$${MARIADB_PASSWORD}" -e "$$SQL" 2>/dev/null || mariadb -u root -e "$$SQL" 2>/dev/null';
    if (composeContent.includes(passwordlessFirstPattern)) {
      composeContent = composeContent.replace(
        passwordlessFirstPattern,
        passwordFirstReplacement
      );
      composeModified = true;
    }

    if (composeModified) {
      try {
        fs.writeFileSync(composePath, composeContent, 'utf-8');
      } catch {
        // ignore
      }
    }
  }

  const envMap = readEnvMap(projectDir);
  const updates: Record<string, string> = {};

  // Si docker-compose mapea MARIADB_ROOT_PASSWORD a DB_PASSWORD y DB_ROOT_PASSWORD quedó desincronizado, unificarlo
  if (
    envMap.DB_PASSWORD &&
    envMap.DB_ROOT_PASSWORD &&
    envMap.DB_PASSWORD !== envMap.DB_ROOT_PASSWORD &&
    /MARIADB_ROOT_PASSWORD\s*:\s*['"]?\$\{DB_PASSWORD/.test(composeContent)
  ) {
    updates.DB_ROOT_PASSWORD = envMap.DB_PASSWORD;
    envMap.DB_ROOT_PASSWORD = envMap.DB_PASSWORD;
  }

  const pickFreePort = (startPort: number): number => {
    let candidate = startPort;
    while (busyPorts.has(candidate)) {
      candidate++;
    }
    busyPorts.add(candidate);
    return candidate;
  };

  const topology = extractComposePortTopology(composeContent);

  // Detectar variable de puerto externo de Base de Datos (ej. DB_EXTERNAL_PORT, FACTUPOS_DB_PORT, POSTGRES_PORT)
  const dbPortVarRegex =
    /\$\{([A-Z0-9_]*PORT[A-Z0-9_]*)(?::-(\d+))?\}:(?:3306|5432|\$\{[A-Z0-9_]+(?::-5432|:-3306)?\})/g;
  const handledExternalVars = new Set<string>();
  let dbMatch: RegExpExecArray | null;
  while ((dbMatch = dbPortVarRegex.exec(composeContent)) !== null) {
    const varName = dbMatch[1];
    handledExternalVars.add(varName);
    const defaultPort = Number(dbMatch[2]) || (varName.includes('POSTGRES') ? 5432 : 3307);
    const currentPort = Number(envMap[varName]) || defaultPort;
    const freeDbPort = pickFreePort(currentPort);
    if (String(freeDbPort) !== envMap[varName]) {
      updates[varName] = String(freeDbPort);
      envMap[varName] = String(freeDbPort);
    }
  }

  // Reasignar en el host cualquier variable externa con puerto interno fijo (ej. ${WEB_PORT:-8094}:8000) si colisiona
  for (const extEntry of topology.externalPortVars) {
    if (handledExternalVars.has(extEntry.varName)) continue;
    handledExternalVars.add(extEntry.varName);
    const currentHostPort =
      Number(envMap[extEntry.varName]) || extEntry.defaultHostPort;
    if (busyPorts.has(currentHostPort)) {
      const freeHostPort = pickFreePort(currentHostPort);
      if (String(freeHostPort) !== envMap[extEntry.varName]) {
        updates[extEntry.varName] = String(freeHostPort);
        envMap[extEntry.varName] = String(freeHostPort);
      }
    } else {
      busyPorts.add(currentHostPort);
    }
  }

  // Verificar FRONTEND_PORT si existe en compose (o en .env cuando no hay compose)
  const frontVarMatch = /\$\{FRONTEND_PORT(?::-(\d+))?\}/.exec(composeContent);
  if (
    !handledExternalVars.has('FRONTEND_PORT') &&
    (frontVarMatch || (!topology.hasComposeContent && envMap.FRONTEND_PORT))
  ) {
    const defaultFront = Number(frontVarMatch?.[1]) || 5173;
    const currentFront = Number(envMap.FRONTEND_PORT) || defaultFront;
    const freeFront = busyPorts.has(currentFront)
      ? pickFreePort(5173)
      : pickFreePort(currentFront);
    if (String(freeFront) !== envMap.FRONTEND_PORT) {
      updates.FRONTEND_PORT = String(freeFront);
      envMap.FRONTEND_PORT = String(freeFront);
    }
  }

  // Verificar BACKEND_PORT / PORT si existe en compose (o en .env cuando no hay compose)
  const backVarMatch = /\$\{BACKEND_PORT(?::-(\d+))?\}/.exec(composeContent);
  if (
    !handledExternalVars.has('BACKEND_PORT') &&
    (backVarMatch || (!topology.hasComposeContent && envMap.BACKEND_PORT))
  ) {
    const defaultBack = Number(backVarMatch?.[1]) || 8000;
    const currentBack = Number(envMap.BACKEND_PORT) || defaultBack;
    const freeBack = pickFreePort(currentBack);
    if (String(freeBack) !== envMap.BACKEND_PORT) {
      updates.BACKEND_PORT = String(freeBack);
      envMap.BACKEND_PORT = String(freeBack);
    }
  }

  const singlePortMatch = /\$\{PORT(?::-(\d+))?\}/.exec(composeContent);
  if (
    !handledExternalVars.has('PORT') &&
    (singlePortMatch || (!topology.hasComposeContent && envMap.PORT))
  ) {
    const defaultPort = Number(singlePortMatch?.[1]) || 3000;
    const currentPort =
      Number(updates.BACKEND_PORT || envMap.PORT) || defaultPort;
    const freePort = busyPorts.has(currentPort)
      ? pickFreePort(currentPort)
      : currentPort;
    if (String(freePort) !== envMap.PORT) {
      updates.PORT = String(freePort);
      envMap.PORT = String(freePort);
    }
  }

  if (Object.keys(updates).length > 0) {
    upsertEnvFileVariables(projectDir, updates);
  }

  // 4. Sincronizar la ruta en Dominios & SSL respetando siempre el puerto interno fijo del contenedor:
  // solo actualizar el puerto de Caddy cuando el puerto interno en docker-compose.yml es dinámico (:${VAR}),
  // y restaurar el puerto interno fijo si la ruta había quedado desincronizada.
  try {
    const msCheck =
      manageProjectMicroservicesUseCase.detectMicroservicesInDirectory(
        projectDir,
        []
      );
    if (!msCheck.isMicroservicesArchitecture) {
      const routes = await domainsService.listRoutes();
      const matchingRoute = routes.find(
        (r) => (r.projectName || '').toLowerCase() === projectName.toLowerCase()
      );
      if (matchingRoute) {
        let routeChanged = false;
        const usesDynamicInternalPort = (varName: string): boolean =>
          !topology.hasComposeContent ||
          topology.dynamicInternalPortVars.has(varName);

        const replaceTargetPort = (target: string, newPort?: string): string => {
          if (!target || !newPort) return target;
          const hostPart = target.replace(/:\d+\s*$/, '').trim();
          const updated = `${hostPart}:${newPort}`;
          if (updated !== target) {
            routeChanged = true;
          }
          return updated;
        };

        const resolveTargetWithFixedOrDynamic = (
          target: string,
          candidateVar: string
        ): string => {
          if (!target) return target;
          const hostPart = target.replace(/:\d+\s*$/, '').trim();
          const fixedList = topology.fixedInternalPortsByContainer.get(hostPart);
          if (fixedList && fixedList.length === 1) {
            return replaceTargetPort(target, fixedList[0]);
          }
          const desiredPort = envMap[candidateVar];
          if (desiredPort && usesDynamicInternalPort(candidateVar)) {
            return replaceTargetPort(target, desiredPort);
          }
          return target;
        };

        let nextFront = matchingRoute.frontendTarget || '';
        let nextBack = matchingRoute.backendTarget || '';

        if (nextFront && nextBack) {
          nextFront = resolveTargetWithFixedOrDynamic(nextFront, 'FRONTEND_PORT');
          const backVar = envMap.BACKEND_PORT ? 'BACKEND_PORT' : 'PORT';
          nextBack = resolveTargetWithFixedOrDynamic(nextBack, backVar);
        } else if (nextFront && !nextBack) {
          const isFront = nextFront.toLowerCase().includes('front');
          const chosenVar = isFront
            ? 'FRONTEND_PORT'
            : envMap.BACKEND_PORT
            ? 'BACKEND_PORT'
            : envMap.PORT
            ? 'PORT'
            : 'FRONTEND_PORT';
          nextFront = resolveTargetWithFixedOrDynamic(nextFront, chosenVar);
        }

        if (routeChanged) {
          await domainsService.saveRoute({
            ...matchingRoute,
            frontendTarget: nextFront,
            backendTarget: nextBack,
          });
        }
      }
    }
  } catch {
    // ignore
  }

  return { ...domainSynced, ...updates };
}

export async function runDockerComposeSafe(
  projectDir: string,
  composeArgs: string,
  timeout = 180000
): Promise<{ stdout: string; stderr: string }> {
  const requestedForceRecreate = composeArgs.includes('--force-recreate');
  const requestedBuild = composeArgs.includes('--build');
  let finalArgs = composeArgs
    .replace(/--force-recreate/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (finalArgs.startsWith('up') && !finalArgs.includes('--remove-orphans')) {
    finalArgs = `${finalArgs} --remove-orphans`;
  }

  if (finalArgs.startsWith('up')) {
    await autoAssignAndPersistProjectPorts(projectDir);
  }

  const existingDbProject = await resolveExistingDbComposeProject(projectDir);
  const env = {
    ...getCleanComposeEnv(projectDir),
    ...readEnvMap(projectDir),
  };
  if (existingDbProject) {
    env.COMPOSE_PROJECT_NAME = existingDbProject;
  }
  const expectedProject = env.COMPOSE_PROJECT_NAME || 'app';

  const projectLabel = path.basename(projectDir);

  if (finalArgs.startsWith('up') || finalArgs.startsWith('build')) {
    resourceGuardService.assertMemoryAvailableForOperation({
      operation: requestedBuild ? 'docker compose build & up' : 'docker compose up',
      targetProject: projectLabel,
      requiresBuild: requestedBuild,
      additionalContainersCount: 1,
    });
  }

  if (finalArgs.startsWith('up')) {
    await reconcileProjectComposeContainers(projectDir, expectedProject);

    // Si es un proyecto de microservicios, controlar selección parcial y compilar secuencialmente (1 por 1) con RAM Watchdog
    const isGeneralUpCommand =
      /^up\s+-d(?:\s+--build)?(?:\s+--remove-orphans)?$/.test(finalArgs);
    if (isGeneralUpCommand) {
      const msTargets =
        manageProjectMicroservicesUseCase.getComposeTargetServicesForUp(
          projectDir
        );
      if (msTargets.isMicroservices && msTargets.activeComposeServices.length > 0) {
        if (
          msTargets.isPartialSelection &&
          msTargets.disabledComposeServices.length > 0
        ) {
          const disabledStr = msTargets.disabledComposeServices.join(' ');
          await execAsync(
            `docker compose stop ${disabledStr} 2>/dev/null || true; docker compose rm -f ${disabledStr} 2>/dev/null || true`,
            { cwd: projectDir, env, timeout: 45000 }
          ).catch(() => null);
        }

        if (requestedBuild) {
          const totalSvcs = msTargets.activeComposeServices.length;
          for (let idx = 0; idx < totalSvcs; idx++) {
            const svc = msTargets.activeComposeServices[idx];
            const safeSvc = svc.replace(/[^a-zA-Z0-9._-]/g, '');
            if (!safeSvc) continue;
            taskTelemetryService.emitTaskStep(
              `==> [Build ${idx + 1}/${totalSvcs}] Construyendo imagen del servicio "${safeSvc}"...`,
              `Build [${idx + 1}/${totalSvcs}] ${safeSvc}`
            );
            resourceGuardService.assertMemoryAvailableForOperation({
              operation: `build microservicio ${safeSvc}`,
              targetProject: projectLabel,
              requiresBuild: true,
              additionalContainersCount: 0,
            });
            await resourceGuardService.execWithMemoryWatchdog(
              `docker compose --ansi never build --progress=plain "${safeSvc}"`,
              {
                cwd: projectDir,
                env,
                timeout: Math.max(timeout, 240000),
                operation: `Build [${idx + 1}/${totalSvcs}] ${safeSvc}`,
                targetProject: projectLabel,
                cleanupComposeDir: projectDir,
              }
            );
          }
          finalArgs = finalArgs.replace(/\s+--build\b/g, '').trim();
        }

        if (msTargets.isPartialSelection) {
          finalArgs = `${finalArgs} ${msTargets.activeComposeServices.join(' ')}`;
        }
      } else if (requestedBuild) {
        taskTelemetryService.emitTaskStep(
          `==> Construyendo imágenes Docker de ${projectLabel} (streaming capa por capa)...`,
          `Docker Build — ${projectLabel}`
        );
        await resourceGuardService.execWithMemoryWatchdog(
          `docker compose --ansi never build --progress=plain`,
          {
            cwd: projectDir,
            env,
            timeout: Math.max(timeout, 240000),
            operation: `docker compose build — ${projectLabel}`,
            targetProject: projectLabel,
            cleanupComposeDir: projectDir,
          }
        );
        finalArgs = finalArgs.replace(/\s+--build\b/g, '').trim();
      }
    }
  }

  try {
    taskTelemetryService.emitTaskStep(
      `==> Ejecutando docker compose ${finalArgs} en ${projectLabel}...`,
      `Docker Compose Up — ${projectLabel}`
    );
    const upRes = await resourceGuardService.execWithMemoryWatchdog(
      `docker compose --ansi never ${finalArgs}`,
      {
        cwd: projectDir,
        env,
        timeout,
        operation: `docker compose ${finalArgs.split(' ')[0]}`,
        targetProject: projectLabel,
        cleanupComposeDir: projectDir,
      }
    );
    if ((requestedForceRecreate || requestedBuild) && finalArgs.startsWith('up')) {
      const msSummary =
        manageProjectMicroservicesUseCase.detectMicroservicesInDirectory(
          projectDir,
          []
        );
      if (msSummary.isMicroservicesArchitecture) {
        // En clústeres de microservicios: reiniciar primero Gateway/Core (sin tocar DB),
        // esperar a que el Gateway abra su puerto interno, y luego reiniciar los microservicios habilitados
        // para que todos se auto-registren inmediatamente en el Gateway/Core.
        const coreAppServices = msSummary.coreServices
          .filter((c) => c.category !== 'database')
          .map((c) => c.serviceName.replace(/[^a-zA-Z0-9._-]/g, ''))
          .filter(Boolean);
        const enabledMsServices = msSummary.microservices
          .filter((m) => m.enabled)
          .map((m) => m.serviceName.replace(/[^a-zA-Z0-9._-]/g, ''))
          .filter(Boolean);

        if (coreAppServices.length > 0) {
          taskTelemetryService.emitTaskStep(
            `==> Sincronizando plano de control / Gateway (${coreAppServices.join(', ')})...`,
            'Sincronizando Gateway Core'
          );
          await execAsync(
            `docker compose restart ${coreAppServices.join(' ')} 2>/dev/null || true`,
            { cwd: projectDir, env, timeout: 60000 }
          ).catch(() => null);
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }

        if (enabledMsServices.length > 0) {
          taskTelemetryService.emitTaskStep(
            `==> Enlazando microservicios activos con Core (${enabledMsServices.join(', ')})...`,
            'Registrando Microservicios en Core'
          );
          await execAsync(
            `docker compose restart ${enabledMsServices.join(' ')} 2>/dev/null || true`,
            { cwd: projectDir, env, timeout: 90000 }
          ).catch(() => null);
        }
      } else {
        const disabledContainers = new Set(
          msSummary.microservices
            .filter((m) => !m.enabled)
            .map((m) => m.containerName.toLowerCase())
        );
        const appContainers = extractComposeContainerNames(projectDir).filter(
          (c) =>
            !isDatabaseContainerName(c) &&
            !disabledContainers.has(c.toLowerCase())
        );
        for (const appC of appContainers) {
          await execAsync(`docker restart "${appC}" 2>/dev/null || true`, {
            timeout: 45000,
          }).catch(() => null);
        }
      }
    }
    return upRes;
  } catch (error: any) {
    if (error instanceof InsufficientServerMemoryException) {
      throw error;
    }
    const errText = `${error?.stderr || ''}\n${error?.stdout || ''}\n${
      error?.message || ''
    }`;

    if (errText.includes('is already in progress')) {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      return await execAsync(`docker compose up -d --remove-orphans`, {
        cwd: projectDir,
        env,
        timeout,
      });
    }

    if (errText.includes('is already in use by container')) {
      const toRemove = new Set<string>();
      const conflictRegex =
        /The container name "\/([^"]+)" is already in use/g;
      let match: RegExpExecArray | null;
      while ((match = conflictRegex.exec(errText)) !== null) {
        const cName = match[1].trim();
        if (
          cName &&
          !PROTECTED_PANEL_CONTAINERS.has(cName) &&
          !isDatabaseContainerName(cName)
        ) {
          toRemove.add(cName);
        }
      }

      for (const cName of toRemove) {
        await execAsync(`docker rm -f "${cName}" 2>/dev/null || true`, {
          timeout: 15000,
        }).catch(() => null);
      }

      return await execAsync(`docker compose ${finalArgs}`, {
        cwd: projectDir,
        env,
        timeout,
      });
    }

    const portMatch = /Bind for 0\.0\.0\.0:(\d+) failed: port is already allocated/.exec(
      errText
    );
    if (portMatch) {
      const busyPort = Number(portMatch[1]);
      const { stdout: portsOut } = await execAsync(
        `docker ps --format "{{.Ports}}"`,
        { timeout: 10000 }
      ).catch(() => ({ stdout: '' }));
      let nextPort = busyPort + 1;
      while (portsOut.includes(`:${nextPort}->`)) {
        nextPort++;
      }

      const currentEnv = readEnvMap(projectDir);
      const portUpdates: Record<string, string> = {};
      for (const [k, v] of Object.entries(currentEnv)) {
        if (k.includes('PORT') && Number(v) === busyPort) {
          portUpdates[k] = String(nextPort);
          env[k] = String(nextPort);
        }
      }
      if (Object.keys(portUpdates).length === 0 && busyPort >= 5170 && busyPort <= 5199) {
        portUpdates.FRONTEND_PORT = String(nextPort);
        env.FRONTEND_PORT = String(nextPort);
      }
      upsertEnvFileVariables(projectDir, portUpdates);
      await reconcileProjectComposeContainers(projectDir, expectedProject);
      return await execAsync(`docker compose ${finalArgs}`, {
        cwd: projectDir,
        env,
        timeout,
      });
    }

    throw error;
  }
}

export class ManageContainerPowerUseCase {
  constructor(
    private readonly runtime: ContainerRuntimePort,
    private readonly projectsRoot = process.env.PROJECTS_ROOT || '/opt/projects',
    private readonly panelSelfDir = process.env.PANEL_SELF_PATH || '/opt/alpanel',
    private readonly onInvalidateCache?: (projectDir: string) => void
  ) {}

  async restartProject(
    projectName: string,
    containerName?: string
  ): Promise<{ success: boolean; output: string }> {
    const projectDir = new ProjectNameVO(projectName).resolvePath(
      this.projectsRoot,
      this.panelSelfDir
    );
    const isSelfPanel = ProjectNameVO.isSelfPanel(projectName, this.panelSelfDir);
    this.onInvalidateCache?.(projectDir);

    try {
      if (containerName) {
        const cleanContainer = containerName.replace(/[^a-zA-Z0-9._-]/g, '');
        if (
          cleanContainer === 'alpanel_server' ||
          cleanContainer === 'alpanel_caddy' ||
          cleanContainer === 'sm_server_panel' ||
          cleanContainer === 'sm_panel_caddy'
        ) {
          setTimeout(() => {
            exec(`docker restart ${cleanContainer}`, () => {});
          }, 1500);
          return {
            success: true,
            output: `==> Reinicio programado para [${cleanContainer}]...\n✅ El contenedor se reiniciará en 1.5 segundos tras entregar esta respuesta para no cortar la conexión del navegador.`,
          };
        }
        const { stdout, stderr } = await execAsync(
          `docker restart ${cleanContainer}`,
          { timeout: 60000 }
        );
        return {
          success: true,
          output: `Contenedor ${cleanContainer} reiniciado.\n${stdout}\n${stderr}`.trim(),
        };
      }

      if (isSelfPanel) {
        const logs: string[] = [];
        logs.push(
          `==> Sincronizando archivos descargados de ALpanel en /app y preparando reinicio atómico...`
        );
        await execAsync(
          `rm -rf /app/public/js /app/public/views /app/src /app/dist_next && mkdir -p /app/src && cp -rf "${projectDir}/public/"* /app/public/ && cp -rf "${projectDir}/src/"* /app/src/ && (cp -rf "${projectDir}/frontend" /app/ 2>/dev/null || true) && (cp -f "${projectDir}/vite.config.ts" /app/vite.config.ts 2>/dev/null || true) && (cp -f "${projectDir}/tsconfig.json" /app/tsconfig.json 2>/dev/null || true) && (cp -f "${projectDir}/tsconfig.frontend.json" /app/tsconfig.frontend.json 2>/dev/null || true) && (cp -rf "${projectDir}/prisma" /app/ 2>/dev/null || true) && (cp -f "${projectDir}/package.json" /app/package.json 2>/dev/null || true)`,
          { timeout: 30000 }
        ).catch(() => null);
        await this.runtime.ensureAlpanelContainerNames();
        const buildRes = await execAsync(
          'npx prisma generate 2>/dev/null || true; npx tsc --outDir /app/dist_next && [ -f /app/dist_next/main.js ] && rm -rf /app/dist && mv /app/dist_next /app/dist',
          {
            cwd: '/app',
            timeout: 120000,
          }
        ).catch((e) => ({ stdout: e?.stdout || '', stderr: e?.stderr || '' }));
        if (buildRes.stdout) logs.push(buildRes.stdout.trim());

        if (fs.existsSync('/app') && !fs.existsSync('/app/dist/main.js')) {
          return {
            success: false,
            output: `❌ Se abortó el reinicio de ALpanel para evitar caída 502 porque /app/dist/main.js no pudo generarse.\n${buildRes.stderr || ''}`.trim(),
          };
        }

        setTimeout(() => {
          exec(
            'docker restart alpanel_server 2>/dev/null || docker restart sm_server_panel',
            () => {}
          );
        }, 1500);
        logs.push(
          `==> Reiniciando servicio principal de ALpanel (alpanel_server)...\n✅ Se mantienen activos alpanel_db (MariaDB) y alpanel_caddy (SSL Proxy) sin interrupción.\n🔄 El panel se reconectará automáticamente en 2 segundos.`
        );
        return {
          success: true,
          output: logs.join('\n'),
        };
      }

      const { stdout, stderr } = await runDockerComposeSafe(
        projectDir,
        'up -d --force-recreate',
        180000
      );
      await domainsService.reloadCaddy().catch(() => null);
      return {
        success: true,
        output: `Proyecto ${projectName} reiniciado y variables .env sincronizadas correctamente.\n${stdout}\n${stderr}`.trim(),
      };
    } catch (error: any) {
      if (error instanceof InsufficientServerMemoryException) {
        throw error;
      }
      return {
        success: false,
        output:
          error?.stderr || error?.message || 'Error al reiniciar el proyecto',
      };
    }
  }

  async startProject(
    projectName: string
  ): Promise<{ success: boolean; output: string }> {
    const projectDir = new ProjectNameVO(projectName).resolvePath(
      this.projectsRoot,
      this.panelSelfDir
    );
    this.onInvalidateCache?.(projectDir);
    try {
      const { stdout, stderr } = await runDockerComposeSafe(
        projectDir,
        'up -d',
        180000
      );
      await domainsService.reloadCaddy().catch(() => null);
      return {
        success: true,
        output:
          [stdout, stderr].filter(Boolean).join('\n').trim() ||
          `Proyecto ${projectName} iniciado.`,
      };
    } catch (error: any) {
      if (error instanceof InsufficientServerMemoryException) {
        throw error;
      }
      return {
        success: false,
        output: error?.stderr || error?.message || 'Error iniciando proyecto',
      };
    }
  }

  async stopProject(
    projectName: string
  ): Promise<{ success: boolean; output: string }> {
    if (ProjectNameVO.isSelfPanel(projectName, this.panelSelfDir)) {
      return {
        success: false,
        output:
          'Por seguridad no puedes detener ALpanel porque es el servidor principal que administra el panel y el proxy SSL.',
      };
    }
    const projectDir = new ProjectNameVO(projectName).resolvePath(
      this.projectsRoot,
      this.panelSelfDir
    );
    this.onInvalidateCache?.(projectDir);
    try {
      const { stdout, stderr } = await execAsync('docker compose stop', {
        cwd: projectDir,
        env: getCleanComposeEnv(projectDir),
        timeout: 120000,
      });
      return {
        success: true,
        output:
          [stdout, stderr].filter(Boolean).join('\n').trim() ||
          `Proyecto ${projectName} detenido.`,
      };
    } catch (error: any) {
      return {
        success: false,
        output: error?.stderr || error?.message || 'Error deteniendo proyecto',
      };
    }
  }

  async rebuildProject(
    projectName: string,
    containerName?: string,
    serviceName?: string
  ): Promise<{ success: boolean; output: string }> {
    const projectDir = new ProjectNameVO(projectName).resolvePath(
      this.projectsRoot,
      this.panelSelfDir
    );
    const isSelfPanel = ProjectNameVO.isSelfPanel(projectName, this.panelSelfDir);
    this.onInvalidateCache?.(projectDir);

    try {
      if (isSelfPanel) {
        const logs: string[] = [];
        logs.push(
          `==> [1/3] Sincronizando código fuente (Frontend Vue 3 + Backend Fastify + Prisma) en /app...`
        );
        await execAsync(
          `rm -rf /app/public/js /app/public/views /app/src /app/dist_next && mkdir -p /app/src && cp -rf "${projectDir}/public/"* /app/public/ && cp -rf "${projectDir}/src/"* /app/src/ && (cp -rf "${projectDir}/frontend" /app/ 2>/dev/null || true) && (cp -f "${projectDir}/vite.config.ts" /app/vite.config.ts 2>/dev/null || true) && (cp -f "${projectDir}/tsconfig.frontend.json" /app/tsconfig.frontend.json 2>/dev/null || true) && (cp -f "${projectDir}/tsconfig.json" /app/tsconfig.json 2>/dev/null || true) && (cp -rf "${projectDir}/prisma" /app/ 2>/dev/null || true) && (cp -f "${projectDir}/package.json" /app/package.json 2>/dev/null || true)`,
          { timeout: 30000 }
        );

        logs.push(
          `==> [2/3] Instalando dependencias y reconstruyendo de forma atómica (vite build + prisma generate + tsc -> /app/dist)...`
        );
        await this.runtime.ensureAlpanelContainerNames();
        await execAsync('npm install --no-audit --no-fund', {
          cwd: '/app',
          timeout: 180000,
        }).catch(() => null);
        const { stdout, stderr } = await execAsync(
          '(npx vite build || true) && (npx prisma generate || true) && npx tsc --outDir /app/dist_next && [ -f /app/dist_next/main.js ] && rm -rf /app/dist && mv /app/dist_next /app/dist',
          {
            cwd: '/app',
            timeout: 180000,
          }
        );
        if (stdout) logs.push(stdout.trim());
        if (stderr) logs.push(stderr.trim());

        if (fs.existsSync('/app') && !fs.existsSync('/app/dist/main.js')) {
          return {
            success: false,
            output: `❌ Rebuild abortado antes de reiniciar: /app/dist/main.js no existe.\n${logs.join('\n')}`,
          };
        }

        logs.push(
          `\n==> [3/3] Rebuild completado exitosamente. Reiniciando contenedor alpanel_server de forma atómica en 1.5s...`
        );

        setTimeout(() => {
          exec(
            'docker restart alpanel_server 2>/dev/null || docker restart sm_server_panel',
            () => {}
          );
        }, 1500);

        return {
          success: true,
          output: logs.join('\n'),
        };
      }

      const existingDbProject = await resolveExistingDbComposeProject(projectDir);
      const env = {
        ...getCleanComposeEnv(projectDir),
        ...readEnvMap(projectDir),
      };
      if (existingDbProject) {
        env.COMPOSE_PROJECT_NAME = existingDbProject;
      }

      if (containerName || serviceName) {
        const cleanContainer = (containerName || '').replace(/[^a-zA-Z0-9._-]/g, '');
        let targetService = (serviceName || '').replace(/[^a-zA-Z0-9._-]/g, '');
        if (!targetService && cleanContainer) {
          const { stdout: svcOut } = await execAsync(
            `docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "${cleanContainer}" 2>/dev/null || true`
          ).catch(() => ({ stdout: '' }));
          targetService = svcOut.trim();
        }

        if (
          PROTECTED_PANEL_CONTAINERS.has(cleanContainer) ||
          isDatabaseContainerName(cleanContainer) ||
          isDatabaseContainerName(targetService)
        ) {
          return {
            success: false,
            output: `⛔ Por protección de datos e infraestructura, no está permitido ejecutar Rebuild sobre contenedores de Base de Datos ni de Proxy SSL (${cleanContainer || targetService}).`,
          };
        }

        const logs: string[] = [];
        const labelTarget = targetService || cleanContainer;
        logs.push(
          taskTelemetryService.emitTaskStep(
            `==> [Paso 1/2] Reconstruyendo imagen sin caché para [${labelTarget}] (sin afectar los demás contenedores ni volúmenes)...`,
            `Rebuild Contenedor [${labelTarget}]`
          )
        );

        if (targetService) {
          resourceGuardService.assertMemoryAvailableForOperation({
            operation: `rebuild --no-cache (${targetService})`,
            targetProject: projectName,
            requiresBuild: true,
            additionalContainersCount: 0,
          });
          const buildRes = await resourceGuardService.execWithMemoryWatchdog(
            `docker compose --ansi never build --no-cache --progress=plain "${targetService}"`,
            {
              cwd: projectDir,
              env,
              timeout: 600000,
              operation: `Rebuild [${targetService}]`,
              targetProject: projectName,
              cleanupComposeDir: projectDir,
            }
          );
          if (buildRes.stdout) logs.push(buildRes.stdout.trim());
          if (buildRes.stderr) logs.push(buildRes.stderr.trim());

          logs.push(
            taskTelemetryService.emitTaskStep(
              `==> [Paso 2/2] Recreando únicamente el servicio [${labelTarget}] en caliente...`,
              `Recreando [${labelTarget}]`
            )
          );
          const upRes = await resourceGuardService.execWithMemoryWatchdog(
            `docker compose --ansi never up -d --no-deps --force-recreate "${targetService}"`,
            {
              cwd: projectDir,
              env,
              timeout: 180000,
              operation: `Recreate [${targetService}]`,
              targetProject: projectName,
              cleanupComposeDir: projectDir,
            }
          );
          if (upRes.stdout) logs.push(upRes.stdout.trim());
          if (upRes.stderr) logs.push(upRes.stderr.trim());

          // Si se reconstruyó únicamente el contenedor Core / Gateway de un clúster de microservicios,
          // re-enlazar los microservicios activos para que se registren de inmediato en el nuevo Core
          const msSummary =
            manageProjectMicroservicesUseCase.detectMicroservicesInDirectory(
              projectDir,
              []
            );
          const sLower = targetService.toLowerCase();
          if (
            msSummary.isMicroservicesArchitecture &&
            (sLower === 'core' ||
              sLower === 'gateway' ||
              sLower === 'api-gateway' ||
              sLower === 'control-plane')
          ) {
            const enabledMsServices = msSummary.microservices
              .filter((m) => m.enabled)
              .map((m) => m.serviceName.replace(/[^a-zA-Z0-9._-]/g, ''))
              .filter(Boolean);
            if (enabledMsServices.length > 0) {
              logs.push(
                taskTelemetryService.emitTaskStep(
                  `==> Sincronizando registro de ${enabledMsServices.length} microservicio(s) contra el nuevo Gateway [${targetService}]...`,
                  'Enlazando microservicios con Core'
                )
              );
              await new Promise((resolve) => setTimeout(resolve, 1500));
              await execAsync(
                `docker compose restart ${enabledMsServices.join(' ')} 2>/dev/null || true`,
                { cwd: projectDir, env, timeout: 90000 }
              ).catch(() => null);
            }
          }
        } else if (cleanContainer) {
          await execAsync(`docker restart "${cleanContainer}"`, { timeout: 60000 });
        }

        await domainsService.reloadCaddy().catch(() => null);
        const doneMsg = `✅ Rebuild individual de [${cleanContainer || targetService}] completado exitosamente conservando intactos los demás contenedores y bases de datos.`;
        logs.push(`\n${taskTelemetryService.emitTaskStep(doneMsg, 'Completado')}`);
        return { success: true, output: logs.join('\n') };
      }

      resourceGuardService.assertMemoryAvailableForOperation({
        operation: 'rebuild --no-cache',
        targetProject: projectName,
        requiresBuild: true,
        additionalContainersCount: 1,
      });

      const logs: string[] = [];
      logs.push(
        `==> [1/2] Reconstruyendo imágenes de aplicación sin caché en ${projectName} (conservando Base de Datos y sus volúmenes)...`
      );
      const msTargets =
        manageProjectMicroservicesUseCase.getComposeTargetServicesForUp(projectDir);
      if (msTargets.isMicroservices && msTargets.activeComposeServices.length > 0) {
        const totalSvcs = msTargets.activeComposeServices.length;
        for (let idx = 0; idx < totalSvcs; idx++) {
          const svc = msTargets.activeComposeServices[idx];
          const safeSvc = svc.replace(/[^a-zA-Z0-9._-]/g, '');
          if (!safeSvc) continue;
          logs.push(
            taskTelemetryService.emitTaskStep(
              `==> [Rebuild ${idx + 1}/${totalSvcs}] Construyendo imagen sin caché del servicio "${safeSvc}"...`,
              `Rebuild [${idx + 1}/${totalSvcs}] ${safeSvc}`
            )
          );
          resourceGuardService.assertMemoryAvailableForOperation({
            operation: `rebuild --no-cache ${safeSvc}`,
            targetProject: projectName,
            requiresBuild: true,
            additionalContainersCount: 0,
          });
          const stepRes = await resourceGuardService.execWithMemoryWatchdog(
            `docker compose --ansi never build --no-cache --progress=plain "${safeSvc}"`,
            {
              cwd: projectDir,
              env,
              timeout: 300000,
              operation: `Rebuild [${idx + 1}/${totalSvcs}] ${safeSvc}`,
              targetProject: projectName,
              cleanupComposeDir: projectDir,
            }
          );
          if (stepRes.stdout) logs.push(stepRes.stdout.trim());
          if (stepRes.stderr) logs.push(stepRes.stderr.trim());
        }
      } else {
        const buildRes = await resourceGuardService.execWithMemoryWatchdog(
          `docker compose --ansi never build --no-cache --progress=plain`,
          {
            cwd: projectDir,
            env,
            timeout: 600000,
            operation: 'rebuild --no-cache',
            targetProject: projectName,
            cleanupComposeDir: projectDir,
          }
        );
        if (buildRes.stdout) logs.push(buildRes.stdout.trim());
        if (buildRes.stderr) logs.push(buildRes.stderr.trim());
      }

      logs.push(
        `\n==> [2/2] Actualizando contenedores de aplicación (manteniendo Base de Datos intacta)...`
      );
      const { stdout, stderr } = await runDockerComposeSafe(
        projectDir,
        'up -d --force-recreate',
        600000
      );
      await domainsService.reloadCaddy().catch(() => null);
      if (stdout) logs.push(stdout.trim());
      if (stderr) logs.push(stderr.trim());
      logs.push(
        `\n✅ Rebuild de ${projectName} completado exitosamente (Base de Datos conservada).`
      );
      return {
        success: true,
        output: logs.join('\n').trim(),
      };
    } catch (error: any) {
      if (error instanceof InsufficientServerMemoryException) {
        throw error;
      }
      return {
        success: false,
        output:
          error?.stderr || error?.message || 'Error en rebuild del proyecto',
      };
    }
  }

  async rebuildDestroyProject(
    projectName: string,
    containerName?: string,
    serviceName?: string
  ): Promise<{ success: boolean; output: string }> {
    if (ProjectNameVO.isSelfPanel(projectName, this.panelSelfDir)) {
      return {
        success: false,
        output:
          'Por seguridad no puedes ejecutar Rebuild Destroy sobre ALpanel porque destruiría el panel principal y su base de datos.',
      };
    }

    const projectDir = new ProjectNameVO(projectName).resolvePath(
      this.projectsRoot,
      this.panelSelfDir
    );
    this.onInvalidateCache?.(projectDir);
    const logs: string[] = [];

    try {
      const existingDbProject = await resolveExistingDbComposeProject(projectDir);
      const env = {
        ...getCleanComposeEnv(projectDir),
        ...readEnvMap(projectDir),
      };
      if (existingDbProject) {
        env.COMPOSE_PROJECT_NAME = existingDbProject;
      }

      if (containerName || serviceName) {
        const cleanContainer = (containerName || '').replace(/[^a-zA-Z0-9._-]/g, '');
        let targetService = (serviceName || '').replace(/[^a-zA-Z0-9._-]/g, '');
        if (!targetService && cleanContainer) {
          const { stdout: svcOut } = await execAsync(
            `docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "${cleanContainer}" 2>/dev/null || true`
          ).catch(() => ({ stdout: '' }));
          targetService = svcOut.trim();
        }

        const mountedVolumes: string[] = [];
        if (cleanContainer) {
          const { stdout: volOut } = await execAsync(
            `docker inspect --format '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}' "${cleanContainer}" 2>/dev/null || true`
          ).catch(() => ({ stdout: '' }));
          for (const v of volOut.trim().split(/\s+/).filter(Boolean)) {
            if (!v.includes('alpanel') && !v.includes('caddy')) {
              mountedVolumes.push(v);
            }
          }
        }

        logs.push(
          `==> [1/4] Destruyendo contenedor [${cleanContainer || targetService}] y limpiando su estado...`
        );
        if (targetService) {
          await execAsync(
            `docker compose rm -f -s -v "${targetService}" 2>/dev/null || true`,
            { cwd: projectDir, env, timeout: 60000 }
          ).catch(() => null);
        }
        if (cleanContainer) {
          await execAsync(`docker rm -f -v "${cleanContainer}" 2>/dev/null || true`, {
            timeout: 30000,
          }).catch(() => null);
        }
        for (const volName of mountedVolumes) {
          logs.push(`   -> Eliminando volumen de datos asociado: ${volName}`);
          await execAsync(`docker volume rm -f "${volName}" 2>/dev/null || true`, {
            timeout: 30000,
          }).catch(() => null);
        }

        logs.push(
          `\n==> [2/4] Reconstruyendo desde cero sin caché el servicio [${targetService || cleanContainer}]...`
        );
        if (targetService) {
          const buildRes = await execAsync(
            `docker compose build --no-cache "${targetService}"`,
            { cwd: projectDir, env, timeout: 600000 }
          ).catch((e) => ({ stdout: e?.stdout || '', stderr: e?.stderr || '' }));
          if (buildRes.stdout) logs.push(buildRes.stdout.trim());
          if (buildRes.stderr) logs.push(buildRes.stderr.trim());

          logs.push(
            `\n==> [3/5] Montando nuevamente el contenedor [${cleanContainer || targetService}] limpio desde cero...`
          );
          const upRes = await execAsync(
            `docker compose up -d --no-deps --force-recreate "${targetService}"`,
            { cwd: projectDir, env, timeout: 180000 }
          );
          if (upRes.stdout) logs.push(upRes.stdout.trim());
          if (upRes.stderr) logs.push(upRes.stderr.trim());
        }

        if (
          isDatabaseContainerName(cleanContainer || targetService) ||
          !(cleanContainer || targetService).toLowerCase().includes('frontend')
        ) {
          logs.push(
            `\n==> [4/5] Ejecutando migraciones de Base de Datos desde cero...`
          );
          if (isDatabaseContainerName(cleanContainer || targetService)) {
            await new Promise((resolve) => setTimeout(resolve, 6000));
          }
          const appCandidates = extractComposeContainerNames(projectDir).filter(
            (c) =>
              !isDatabaseContainerName(c) &&
              !c.toLowerCase().includes('frontend') &&
              !c.toLowerCase().includes('nginx') &&
              !c.toLowerCase().includes('vue')
          );
          for (const appC of appCandidates) {
            const { stdout: migOut, stderr: migErr } = await execAsync(
              `docker exec "${appC}" sh -c "if [ -f manage.py ]; then python manage.py makemigrations --noinput && python manage.py migrate --noinput; elif [ -f artisan ]; then php artisan migrate:fresh --seed --force; elif [ -f prisma/schema.prisma ]; then npx prisma db push --accept-data-loss; fi" 2>/dev/null || true`,
              { timeout: 120000 }
            ).catch((e) => ({ stdout: e?.stdout || '', stderr: e?.stderr || '' }));
            if (migOut && migOut.trim()) logs.push(migOut.trim());
            if (migErr && migErr.trim()) logs.push(migErr.trim());
          }
        }

        logs.push(`\n==> [5/5] Recargando proxy SSL (Caddy)...`);
        await domainsService.reloadCaddy().catch(() => null);
        logs.push(
          `\n✅ Rebuild Destroy de [${cleanContainer || targetService}] completado desde cero.`
        );
        return { success: true, output: logs.join('\n') };
      }

      const composeContainers = extractComposeContainerNames(projectDir);
      const allProjectVolumes = new Set<string>();
      for (const cName of composeContainers) {
        const { stdout: volOut } = await execAsync(
          `docker inspect --format '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}' "${cName}" 2>/dev/null || true`
        ).catch(() => ({ stdout: '' }));
        for (const v of volOut.trim().split(/\s+/).filter(Boolean)) {
          if (!v.includes('alpanel') && !v.includes('caddy')) {
            allProjectVolumes.add(v);
          }
        }
      }

      logs.push(
        `==> [1/5] Apagando y destruyendo TODOS los contenedores, imágenes locales, redes y volúmenes de ${projectName} (docker compose down -v --rmi local --remove-orphans)...`
      );
      const downRes = await execAsync(
        `docker compose down -v --rmi local --remove-orphans`,
        { cwd: projectDir, env, timeout: 300000 }
      ).catch((e) => ({ stdout: e?.stdout || '', stderr: e?.stderr || '' }));
      if (downRes.stdout) logs.push(downRes.stdout.trim());
      if (downRes.stderr) logs.push(downRes.stderr.trim());

      for (const cName of composeContainers) {
        await execAsync(`docker rm -f -v "${cName}" 2>/dev/null || true`, {
          timeout: 20000,
        }).catch(() => null);
      }
      for (const volName of allProjectVolumes) {
        logs.push(`   -> Eliminando volumen de datos: ${volName}`);
        await execAsync(`docker volume rm -f "${volName}" 2>/dev/null || true`, {
          timeout: 30000,
        }).catch(() => null);
      }

      logs.push(
        `\n==> [2/5] Limpiando archivos temporales y caché (__pycache__, .pyc)...`
      );
      await execAsync(
        `find "${projectDir}" -type d -name "__pycache__" -exec rm -rf {} + 2>/dev/null || true`
      ).catch(() => null);

      await autoAssignAndPersistProjectPorts(projectDir);
      const updatedEnv = {
        ...getCleanComposeEnv(projectDir),
        ...readEnvMap(projectDir),
      };

      resourceGuardService.assertMemoryAvailableForOperation({
        operation: 'rebuild-destroy --no-cache',
        targetProject: projectName,
        requiresBuild: true,
        additionalContainersCount: 2,
      });

      logs.push(
        `\n==> [3/5] Reconstruyendo todas las imágenes desde cero sin caché (docker compose build --no-cache)...`
      );
      const msTargets =
        manageProjectMicroservicesUseCase.getComposeTargetServicesForUp(projectDir);
      if (msTargets.isMicroservices && msTargets.activeComposeServices.length > 0) {
        const totalSvcs = msTargets.activeComposeServices.length;
        for (let idx = 0; idx < totalSvcs; idx++) {
          const svc = msTargets.activeComposeServices[idx];
          const safeSvc = svc.replace(/[^a-zA-Z0-9._-]/g, '');
          if (!safeSvc) continue;
          logs.push(
            taskTelemetryService.emitTaskStep(
              `==> [Rebuild Destroy ${idx + 1}/${totalSvcs}] Construyendo desde cero "${safeSvc}"...`,
              `Rebuild Destroy [${idx + 1}/${totalSvcs}] ${safeSvc}`
            )
          );
          resourceGuardService.assertMemoryAvailableForOperation({
            operation: `rebuild-destroy build ${safeSvc}`,
            targetProject: projectName,
            requiresBuild: true,
            additionalContainersCount: 0,
          });
          const stepRes = await resourceGuardService.execWithMemoryWatchdog(
            `docker compose --ansi never build --no-cache --progress=plain "${safeSvc}"`,
            {
              cwd: projectDir,
              env: updatedEnv,
              timeout: 300000,
              operation: `Rebuild Destroy [${idx + 1}/${totalSvcs}] ${safeSvc}`,
              targetProject: projectName,
              cleanupComposeDir: projectDir,
            }
          );
          if (stepRes.stdout) logs.push(stepRes.stdout.trim());
          if (stepRes.stderr) logs.push(stepRes.stderr.trim());
        }
      } else {
        const buildRes = await resourceGuardService.execWithMemoryWatchdog(
          `docker compose --ansi never build --no-cache --progress=plain`,
          {
            cwd: projectDir,
            env: updatedEnv,
            timeout: 600000,
            operation: 'rebuild-destroy build',
            targetProject: projectName,
            cleanupComposeDir: projectDir,
          }
        );
        if (buildRes.stdout) logs.push(buildRes.stdout.trim());
        if (buildRes.stderr) logs.push(buildRes.stderr.trim());
      }

      logs.push(
        `\n==> [4/5] Montando todo el proyecto ${projectName} de nuevo desde cero (docker compose up -d --force-recreate)...`
      );
      const upRes = await runDockerComposeSafe(
        projectDir,
        'up -d --force-recreate',
        300000
      );
      if (upRes.stdout) logs.push(upRes.stdout.trim());
      if (upRes.stderr) logs.push(upRes.stderr.trim());

      logs.push(
        `\n==> [5/5] Ejecutando migraciones de Base de Datos desde cero...`
      );
      const appCandidates = composeContainers.filter(
        (c) =>
          !isDatabaseContainerName(c) &&
          !c.toLowerCase().includes('frontend') &&
          !c.toLowerCase().includes('nginx') &&
          !c.toLowerCase().includes('vue')
      );
      for (const appC of appCandidates) {
        const { stdout: migOut, stderr: migErr } = await execAsync(
          `docker exec "${appC}" sh -c "if [ -f manage.py ]; then python manage.py makemigrations --noinput && python manage.py migrate --noinput; elif [ -f artisan ]; then php artisan migrate:fresh --seed --force; elif [ -f prisma/schema.prisma ]; then npx prisma db push --accept-data-loss; fi" 2>/dev/null || true`,
          { timeout: 120000 }
        ).catch((e) => ({ stdout: e?.stdout || '', stderr: e?.stderr || '' }));
        if (migOut && migOut.trim()) logs.push(migOut.trim());
        if (migErr && migErr.trim()) logs.push(migErr.trim());
      }

      await domainsService.reloadCaddy().catch(() => null);
      logs.push(
        `\n✅ Rebuild Destroy de ${projectName} completado. Todo el entorno y la Base de Datos fueron destruidos, migrados y montados desde cero.`
      );
      return { success: true, output: logs.join('\n') };
    } catch (error: any) {
      if (error instanceof InsufficientServerMemoryException) {
        throw error;
      }
      logs.push(
        `\n❌ Error durante Rebuild Destroy: ${
          error?.stderr || error?.message || 'Error desconocido'
        }`
      );
      return {
        success: false,
        output: logs.join('\n'),
      };
    }
  }

  async clearProjectCache(
    projectName: string,
    listProjectsFn: () => Promise<ProjectInfo[]>
  ): Promise<{ success: boolean; output: string }> {
    const projectDir = new ProjectNameVO(projectName).resolvePath(
      this.projectsRoot,
      this.panelSelfDir
    );
    const isSelfPanel = ProjectNameVO.isSelfPanel(projectName, this.panelSelfDir);
    const logs: string[] = [];
    try {
      logs.push(`==> Limpiando caché de aplicación en ${projectName}...`);
      if (isSelfPanel) {
        await execAsync('npm cache clean --force 2>/dev/null || true');
        await execAsync(
          `cp -rf "${projectDir}/public/"* /app/public/ 2>/dev/null || true`
        );
        logs.push(
          '==> Caché de npm y archivos estáticos de ALpanel refrescados en memoria.'
        );
        logs.push(
          '✅ Limpieza de caché de ALpanel completada sin interrumpir la conexión.'
        );
        return { success: true, output: logs.join('\n') };
      }

      await execAsync(
        `find "${projectDir}" -type d -name "__pycache__" -exec rm -rf {} + 2>/dev/null || true`
      );

      const projects = await listProjectsFn();
      const proj = projects.find(
        (p) => p.name.toLowerCase() === projectName.toLowerCase()
      );
      const appContainer = proj?.containers.find(
        (c) => c.role === 'backend' && c.state === 'running'
      );

      if (appContainer) {
        const cName = appContainer.name;
        const { stdout } = await execAsync(
          `docker exec ${cName} sh -c "if [ -f artisan ]; then php artisan optimize:clear; elif [ -f symfony ]; then php symfony cc; elif [ -f manage.py ]; then find . -name '*.pyc' -delete && echo 'Archivos .pyc y __pycache__ de Django eliminados.'; fi" 2>/dev/null || true`
        );
        if (stdout && stdout.trim()) {
          logs.push(stdout.trim());
        }
      }

      logs.push(
        '==> Reiniciando contenedores de aplicación (manteniendo Base de Datos activa sin interrupción)...'
      );
      const appContainers = extractComposeContainerNames(projectDir).filter(
        (c) => !isDatabaseContainerName(c)
      );
      for (const appC of appContainers) {
        await execAsync(`docker restart "${appC}" 2>/dev/null || true`, {
          timeout: 60000,
        }).catch(() => null);
      }
      logs.push(`✅ Caché limpiada y servicios de ${projectName} recargados.`);

      return { success: true, output: logs.join('\n') };
    } catch (error: any) {
      return {
        success: false,
        output:
          error?.stderr ||
          error?.message ||
          'Error limpiando caché del proyecto',
      };
    }
  }

  async getContainerLogs(containerName: string, tail = 150): Promise<string> {
    const clean = containerName.replace(/[^a-zA-Z0-9._-]/g, '');
    try {
      const { stdout } = await execAsync(
        `docker logs --tail ${Number(tail) || 150} ${clean} 2>&1`,
        { timeout: 15000 }
      );
      return stdout.trim() || 'Sin logs recientes.';
    } catch (error: any) {
      return (
        error?.stdout ||
        error?.stderr ||
        error?.message ||
        'No se pudieron obtener los logs.'
      );
    }
  }

  async deleteProject(
    projectName: string
  ): Promise<{ success: boolean; output: string }> {
    if (ProjectNameVO.isSelfPanel(projectName, this.panelSelfDir)) {
      return {
        success: false,
        output: '⛔ Por seguridad no se permite eliminar el proyecto principal ALpanel.',
      };
    }

    let projectDir: string;
    try {
      projectDir = new ProjectNameVO(projectName).resolvePath(
        this.projectsRoot,
        this.panelSelfDir
      );
    } catch (err: any) {
      return {
        success: false,
        output: err?.message || 'Nombre de proyecto inválido.',
      };
    }

    const resolvedRoot = path.resolve(this.projectsRoot);
    const resolvedTarget = path.resolve(projectDir);
    if (!resolvedTarget.startsWith(resolvedRoot + path.sep)) {
      return {
        success: false,
        output: '⛔ Ruta de proyecto fuera del directorio raíz permitido.',
      };
    }

    if (!fs.existsSync(resolvedTarget)) {
      return {
        success: false,
        output: `El proyecto "${projectName}" no existe en ${resolvedTarget}.`,
      };
    }

    const logs: string[] = [];
    const env = {
      ...getCleanComposeEnv(resolvedTarget),
      ...readEnvMap(resolvedTarget),
    };

    try {
      const composeContainers = extractComposeContainerNames(resolvedTarget);
      const allProjectVolumes = new Set<string>();
      for (const cName of composeContainers) {
        if (PROTECTED_PANEL_CONTAINERS.has(cName)) continue;
        const { stdout: volOut } = await execAsync(
          `docker inspect --format '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}' "${cName}" 2>/dev/null || true`
        ).catch(() => ({ stdout: '' }));
        for (const v of volOut.trim().split(/\s+/).filter(Boolean)) {
          if (!v.includes('alpanel') && !v.includes('caddy')) {
            allProjectVolumes.add(v);
          }
        }
      }

      logs.push(
        `==> [1/4] Deteniendo y eliminando contenedores, redes, imágenes locales y volúmenes de ${projectName}...`
      );
      if (
        fs.existsSync(path.join(resolvedTarget, 'docker-compose.yml')) ||
        fs.existsSync(path.join(resolvedTarget, 'docker-compose.yaml'))
      ) {
        const downRes = await execAsync(
          `docker compose down -v --rmi local --remove-orphans`,
          { cwd: resolvedTarget, env, timeout: 180000 }
        ).catch((e) => ({ stdout: e?.stdout || '', stderr: e?.stderr || '' }));
        if (downRes.stdout) logs.push(downRes.stdout.trim());
        if (downRes.stderr) logs.push(downRes.stderr.trim());
      }

      for (const cName of composeContainers) {
        if (PROTECTED_PANEL_CONTAINERS.has(cName)) continue;
        await execAsync(`docker rm -f -v "${cName}" 2>/dev/null || true`, {
          timeout: 20000,
        }).catch(() => null);
      }

      for (const volName of allProjectVolumes) {
        logs.push(`   -> Eliminando volumen de datos: ${volName}`);
        await execAsync(`docker volume rm -f "${volName}" 2>/dev/null || true`, {
          timeout: 30000,
        }).catch(() => null);
      }

      logs.push(`==> [2/4] Desvinculando dominios SSL asociados en Caddy...`);
      try {
        const routes = await domainsService.listRoutes();
        const matchingRoutes = routes.filter(
          (r) => (r.projectName || '').toLowerCase() === projectName.toLowerCase()
        );
        for (const route of matchingRoutes) {
          await domainsService.deleteRoute(route.id);
          logs.push(`   -> Dominio eliminado: ${route.domain}`);
        }
        if (matchingRoutes.length > 0) {
          await domainsService.reloadCaddy().catch(() => null);
        }
      } catch {
        // Ignore domain cleanup error
      }

      logs.push(`==> [3/4] Eliminando carpeta del proyecto (${resolvedTarget})...`);
      fs.rmSync(resolvedTarget, { recursive: true, force: true });

      logs.push(`==> [4/4] Refrescando catálogo de proyectos en ALpanel...`);
      this.onInvalidateCache?.(resolvedTarget);
      logs.push(`\n🗑️ Proyecto "${projectName}" eliminado completamente del servidor.`);
      return { success: true, output: logs.join('\n') };
    } catch (error: any) {
      logs.push(
        `\n❌ Error eliminando el proyecto ${projectName}: ${
          error?.stderr || error?.message || 'Error desconocido'
        }`
      );
      return { success: false, output: logs.join('\n') };
    }
  }

  async applyMicroservicesSelection(
    projectName: string,
    enabledMicroservices: string[]
  ): Promise<{
    success: boolean;
    output: string;
    microservices?: ReturnType<
      typeof manageProjectMicroservicesUseCase.detectMicroservicesInDirectory
    >;
  }> {
    const projectDir = new ProjectNameVO(projectName).resolvePath(
      this.projectsRoot,
      this.panelSelfDir
    );
    this.onInvalidateCache?.(projectDir);
    const logs: string[] = [];

    try {
      logs.push(
        `==> [1/3] Guardando configuración de microservicios integrados para ${projectName}...`
      );
      const updatedSummary =
        manageProjectMicroservicesUseCase.saveSelectionToProjectDir(
          projectDir,
          enabledMicroservices
        );

      const targets =
        manageProjectMicroservicesUseCase.getComposeTargetServicesForUp(
          projectDir
        );

      logs.push(
        `   -> Microservicios activos (${updatedSummary.enabledMicroservicesCount}/${updatedSummary.totalMicroservices}): ${
          updatedSummary.enabledServiceNames.join(', ') || 'ninguno (solo Core)'
        }`
      );

      const existingDbProject = await resolveExistingDbComposeProject(
        projectDir
      );
      const env = {
        ...getCleanComposeEnv(projectDir),
        ...readEnvMap(projectDir),
      };
      if (existingDbProject) {
        env.COMPOSE_PROJECT_NAME = existingDbProject;
      }

      if (targets.disabledComposeServices.length > 0) {
        const disabledStr = targets.disabledComposeServices.join(' ');
        logs.push(
          `==> [2/3] Deteniendo y desacoplando microservicios excluidos (${disabledStr})...`
        );
        await execAsync(
          `docker compose stop ${disabledStr} 2>/dev/null || true; docker compose rm -f ${disabledStr} 2>/dev/null || true`,
          { cwd: projectDir, env, timeout: 60000 }
        ).catch(() => null);
      } else {
        logs.push(`==> [2/3] Todos los microservicios están seleccionados.`);
      }

      logs.push(
        `==> [3/3] Verificando presupuesto de RAM y sincronizando servicios Core + Microservicios integrados...`
      );
      resourceGuardService.assertMemoryAvailableForOperation({
        operation: `integrar ${updatedSummary.enabledMicroservicesCount} microservicios`,
        targetProject: projectName,
        requiresBuild: false,
        additionalContainersCount: Math.max(
          1,
          updatedSummary.enabledMicroservicesCount -
            updatedSummary.runningMicroservicesCount
        ),
      });

      const upRes = await runDockerComposeSafe(
        projectDir,
        'up -d --force-recreate',
        240000
      );
      if (upRes.stdout) logs.push(upRes.stdout.trim());
      if (upRes.stderr) logs.push(upRes.stderr.trim());

      this.onInvalidateCache?.(projectDir);
      logs.push(
        `✅ Topología de microservicios de ${projectName} aplicada exitosamente.`
      );
      return {
        success: true,
        output: logs.join('\n'),
        microservices: updatedSummary,
      };
    } catch (error: any) {
      if (error instanceof InsufficientServerMemoryException) {
        throw error;
      }
      logs.push(
        `❌ Error aplicando microservicios: ${
          error?.stderr || error?.message || 'Error desconocido'
        }`
      );
      return { success: false, output: logs.join('\n') };
    }
  }
}
