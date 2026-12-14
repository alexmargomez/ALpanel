import fs from 'fs';
import os from 'os';
import path from 'path';
import Docker from 'dockerode';
import {
  ContainerRuntimePort,
  InspectedContainerConfig,
  LiveContainerMetrics,
} from '../../../src/modules/projects/application/ports/container-runtime.port';
import { GitRepositoryPort } from '../../../src/modules/projects/application/ports/git-repository.port';
import { ManageProjectEnvUseCase } from '../../../src/modules/projects/application/use-cases/manage-project-env.use-case';
import { ManageProjectDbUseCase } from '../../../src/modules/projects/application/use-cases/manage-project-db.use-case';
import {
  ManageContainerPowerUseCase,
  extractComposeContainerNames,
  extractComposePortTopology,
  getCleanComposeEnv,
  syncDomainRoutePortsToProjectEnv,
  upsertEnvFileVariables,
} from '../../../src/modules/projects/application/use-cases/manage-container-power.use-case';
import { ListProjectsUseCase } from '../../../src/modules/projects/application/use-cases/list-projects.use-case';
import {
  ManageProjectCronjobsUseCase,
  matchesCronExpression,
} from '../../../src/modules/projects/application/use-cases/manage-project-cronjobs.use-case';
import { ManageProjectTerminalUseCase } from '../../../src/modules/projects/application/use-cases/manage-project-terminal.use-case';
import {
  ManageProjectErdUseCase,
  parsePrismaSchemaToErd,
} from '../../../src/modules/projects/application/use-cases/manage-project-erd.use-case';
import { ManageProjectMicroservicesUseCase } from '../../../src/modules/projects/application/use-cases/manage-project-microservices.use-case';
import { FilesystemDiskAdapter } from '../../../src/modules/projects/infrastructure/adapters/filesystem-disk.adapter';
import { DockerodeRuntimeAdapter } from '../../../src/modules/projects/infrastructure/adapters/dockerode-runtime.adapter';
import { ContainerStatInfo } from '../../../src/modules/projects/domain/entities/project.entity';

class InMemoryContainerRuntimeMock implements ContainerRuntimePort {
  public containers: Docker.ContainerInfo[] = [];
  public inspectedConfigs = new Map<string, InspectedContainerConfig>();

  invalidateCache(): void {}

  async listAllContainers(): Promise<Docker.ContainerInfo[]> {
    return this.containers;
  }

  detectRole(serviceName: string, image: string): ContainerStatInfo['role'] {
    return DockerodeRuntimeAdapter.prototype.detectRole.call(
      this,
      serviceName,
      image
    );
  }

  getContainerLiveStats(
    _containerId: string,
    isRunning: boolean
  ): LiveContainerMetrics {
    return isRunning
      ? {
          cpuPercent: 12.5,
          memoryBytes: 104857600,
          memoryLimitBytes: 536870912,
          memoryPercent: 19.5,
        }
      : {
          cpuPercent: 0,
          memoryBytes: 0,
          memoryLimitBytes: 0,
          memoryPercent: 0,
        };
  }

  async inspectContainerConfig(
    containerId: string
  ): Promise<InspectedContainerConfig> {
    return (
      this.inspectedConfigs.get(containerId) || {
        env: {},
        externalPort: '',
        internalPort: '3306',
      }
    );
  }

  async ensureAlpanelContainerNames(): Promise<void> {}
}

class InMemoryGitRepositoryMock implements GitRepositoryPort {
  invalidateCache(): void {}
  async getGitInfo() {
    return {
      isRepo: true,
      branch: 'develop',
      commitHash: 'a1b2c3d',
      commitMessage: 'feat: hexagonal architecture',
      remoteUrl: 'https://github.com/alexmargomez/ALpanel.git',
      behindCount: 0,
    };
  }
  async checkRemoteUpdates() {
    return {
      success: true,
      behindCount: 0,
      output: 'Already up to date.',
    };
  }
}

describe('Projects Module — Application Use Cases & Adapters', () => {
  it('DockerodeRuntimeAdapter.detectRole clasifica correctamente database, proxy, frontend y backend', () => {
    const runtime = new InMemoryContainerRuntimeMock();
    expect(runtime.detectRole('db', 'mariadb:10.11')).toBe('database');
    expect(runtime.detectRole('cache', 'redis:7-alpine')).toBe('database');
    expect(runtime.detectRole('alpanel_caddy', 'caddy:2-alpine')).toBe('proxy');
    expect(runtime.detectRole('web_front', 'node:20-vite')).toBe('frontend');
    expect(runtime.detectRole('api_server', 'node:20-alpine')).toBe('backend');
  });

  it('ManageProjectEnvUseCase lee .env.example como fallback y guarda .env con permisos 0600', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'alpanel-env-'));
    const projDir = path.join(tmpBase, 'mi_proyecto');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, '.env.example'), 'PORT=4000\n', 'utf-8');

    const onInvalidate = jest.fn();
    const useCase = new ManageProjectEnvUseCase(
      tmpBase,
      path.join(tmpBase, 'alpanel'),
      onInvalidate
    );

    try {
      const initial = useCase.getEnvFileContent('mi_proyecto');
      expect(initial.exists).toBe(false);
      expect(initial.content).toBe('PORT=4000\n');

      const restartMock = jest
        .fn()
        .mockResolvedValue({ success: true, output: 'Reiniciado mock' });

      const saveRes = await useCase.saveEnvFileContent(
        'mi_proyecto',
        'PORT=5000\nDB_HOST=db\n',
        true,
        restartMock
      );

      expect(saveRes.success).toBe(true);
      expect(restartMock).toHaveBeenCalledWith('mi_proyecto');
      expect(onInvalidate).toHaveBeenCalledWith(path.resolve(projDir));

      const afterSave = useCase.getEnvFileContent('mi_proyecto');
      expect(afterSave.exists).toBe(true);
      expect(afterSave.content).toBe('PORT=5000\nDB_HOST=db\n');

      const mode = fs.statSync(path.join(projDir, '.env')).mode & 0o777;
      expect(mode).toBe(0o600);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('ManageProjectDbUseCase extrae credenciales MariaDB y PostgreSQL o reporta hasDatabase=false', async () => {
    const runtime = new InMemoryContainerRuntimeMock();
    runtime.inspectedConfigs.set('container_db_1', {
      env: {
        MYSQL_DATABASE: 'hc_clinica',
        MYSQL_USER: 'hc_user',
        MYSQL_PASSWORD: 'secret_password',
        MYSQL_ROOT_PASSWORD: 'root_password',
      },
      externalPort: '3307',
      internalPort: '3306',
    });

    const dbUseCase = new ManageProjectDbUseCase(runtime, '/opt/alpanel');

    const noDb = await dbUseCase.extractDatabaseInfo(
      '/tmp/no_db',
      [],
      {},
      '203.0.113.10'
    );
    expect(noDb.hasDatabase).toBe(false);
    expect(noDb.status).toBe('none');

    const mariaDb = await dbUseCase.extractDatabaseInfo(
      '/tmp/hc_proj',
      [
        {
          id: 'container_db_1',
          name: 'hc_db',
          serviceName: 'db',
          image: 'mariadb:10.11',
          state: 'running',
          status: 'Up 2 hours',
          cpuPercent: 1,
          memoryBytes: 1024,
          memoryLimitBytes: 2048,
          memoryPercent: 50,
          ports: ['3307->3306/tcp'],
          role: 'database',
        },
      ],
      {},
      '203.0.113.10'
    );

    expect(mariaDb.hasDatabase).toBe(true);
    expect(mariaDb.database).toBe('hc_clinica');
    expect(mariaDb.username).toBe('hc_user');
    expect(mariaDb.port).toBe('3307');
    expect(mariaDb.connectionUrl).toBe(
      'mysql://hc_user:secret_password@203.0.113.10:3307/hc_clinica'
    );
    expect(mariaDb.cliCommand).toMatch(/mysql -h 203\.0\.113\.10 -P 3307/);
  });

  it('ManageContainerPowerUseCase impide detener o eliminar el contenedor principal de ALpanel por seguridad y elimina proyectos alojados', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'alpanel-del-'));
    const projDir = path.join(tmpBase, 'demo_delete_app');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, 'README.md'), '# demo', 'utf-8');

    const runtime = new InMemoryContainerRuntimeMock();
    const powerUseCase = new ManageContainerPowerUseCase(
      runtime,
      tmpBase,
      '/opt/alpanel'
    );

    try {
      const stopRes = await powerUseCase.stopProject('alpanel');
      expect(stopRes.success).toBe(false);
      expect(stopRes.output).toMatch(/no puedes detener ALpanel/i);

      const delSelfRes = await powerUseCase.deleteProject('alpanel');
      expect(delSelfRes.success).toBe(false);
      expect(delSelfRes.output).toMatch(/eliminar el proyecto principal ALpanel/i);

      const delProjRes = await powerUseCase.deleteProject('demo_delete_app');
      expect(delProjRes.success).toBe(true);
      expect(fs.existsSync(projDir)).toBe(false);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('ListProjectsUseCase descubre proyectos, agrega métricas y ordena ALpanel primero', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'alpanel-list-'));
    const projectsRoot = path.join(tmpBase, 'projects');
    const panelSelfDir = path.join(tmpBase, 'alpanel');
    const appDir = path.join(projectsRoot, 'zeta_crm');
    fs.mkdirSync(panelSelfDir, { recursive: true });
    fs.mkdirSync(appDir, { recursive: true });

    fs.writeFileSync(path.join(panelSelfDir, 'package.json'), '{}', 'utf-8');
    fs.writeFileSync(path.join(appDir, 'manage.py'), '# django', 'utf-8');
    fs.writeFileSync(
      path.join(appDir, 'docker-compose.yml'),
      'version: "3"',
      'utf-8'
    );

    const runtime = new InMemoryContainerRuntimeMock();
    runtime.containers = [
      {
        Id: '1234567890abcdef',
        Names: ['/zeta_crm_backend'],
        Image: 'python:3.11',
        State: 'running',
        Status: 'Up 5 minutes',
        Ports: [{ PrivatePort: 8000, PublicPort: 8000, Type: 'tcp' }],
        Labels: {
          'com.docker.compose.project': 'zeta_crm',
          'com.docker.compose.service': 'backend',
          'com.docker.compose.project.working_dir': appDir,
        },
      } as any,
    ];

    const gitMock = new InMemoryGitRepositoryMock();
    const diskAdapter = new FilesystemDiskAdapter();
    jest.spyOn(diskAdapter, 'getDirectoryDiskSize').mockResolvedValue(4096);

    const dbUseCase = new ManageProjectDbUseCase(runtime, panelSelfDir);
    const hostServiceMock: any = {
      getPublicIp: jest.fn().mockResolvedValue('198.51.100.25'),
    };

    const listUseCase = new ListProjectsUseCase(
      hostServiceMock,
      runtime,
      gitMock,
      diskAdapter,
      dbUseCase,
      projectsRoot,
      panelSelfDir
    );

    try {
      const projects = await listUseCase.execute();
      expect(projects).toHaveLength(2);
      expect(projects[0].name).toBe('alpanel');
      expect(projects[1].name).toBe('zeta_crm');
      expect(projects[1].status).toBe('running');
      expect(projects[1].stack).toContain('Python / Django');
      expect(projects[1].containers).toHaveLength(1);
      expect(projects[1].resources.cpuPercent).toBe(12.5);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('FilesystemDiskAdapter.detectStack detecta PHP / Laravel y React en subcarpetas personalizadas (ej. API_REST y Frontend)', () => {
    const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), 'alpanel-stack-'));
    const apiRestDir = path.join(tmpProj, 'API_REST');
    const frontendDir = path.join(tmpProj, 'Frontend');
    fs.mkdirSync(apiRestDir, { recursive: true });
    fs.mkdirSync(frontendDir, { recursive: true });

    fs.writeFileSync(path.join(apiRestDir, 'artisan'), '#!/usr/bin/env php', 'utf-8');
    fs.writeFileSync(
      path.join(apiRestDir, 'package.json'),
      JSON.stringify({ devDependencies: { vite: '^5.0.0' } }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(frontendDir, 'package.json'),
      JSON.stringify({ dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' } }),
      'utf-8'
    );

    const diskAdapter = new FilesystemDiskAdapter();
    try {
      const stacks = diskAdapter.detectStack(tmpProj, [
        {
          id: 'db1',
          name: 'factupos-mariadb',
          serviceName: 'db',
          image: 'mariadb:11.4',
          state: 'running',
          status: 'Up',
          cpuPercent: 0,
          memoryBytes: 0,
          memoryLimitBytes: 0,
          memoryPercent: 0,
          ports: [],
          role: 'database',
        },
      ]);

      expect(stacks).toEqual(['PHP / Laravel', 'React', 'MariaDB']);
    } finally {
      fs.rmSync(tmpProj, { recursive: true, force: true });
    }
  });

  it('getCleanComposeEnv aísla las variables DB_HOST de ALpanel y soporta variables MARIADB_*', async () => {
    const prevDbHost = process.env.DB_HOST;
    process.env.DB_HOST = 'panel_db';
    try {
      const cleanEnv = getCleanComposeEnv('/opt/projects/Factupos');
      expect(cleanEnv.DB_HOST).toBeUndefined();
      expect(cleanEnv.COMPOSE_PROJECT_NAME).toBe('factupos');

      const runtime = new InMemoryContainerRuntimeMock();
      runtime.inspectedConfigs.set('factupos_db_id', {
        env: {
          MARIADB_DATABASE: 'factupos',
          MARIADB_USER: 'factupos_user',
          MARIADB_PASSWORD: 'factupos_pass',
          MARIADB_ROOT_PASSWORD: 'root_factupos_pass',
        },
        externalPort: '3307',
        internalPort: '3306',
      });

      const dbUseCase = new ManageProjectDbUseCase(runtime, '/opt/alpanel');
      const info = await dbUseCase.extractDatabaseInfo(
        '/opt/projects/Factupos',
        [
          {
            id: 'factupos_db_id',
            name: 'factupos-mariadb',
            serviceName: 'db',
            image: 'mariadb:11.4',
            state: 'running',
            status: 'Up',
            cpuPercent: 0,
            memoryBytes: 0,
            memoryLimitBytes: 0,
            memoryPercent: 0,
            ports: [],
            role: 'database',
          },
        ],
        { DB_HOST: 'db' },
        '51.222.81.132'
      );

      expect(info.database).toBe('factupos');
      expect(info.username).toBe('factupos_user');
      expect(info.password).toBe('factupos_pass');
      expect(info.rootPassword).toBe('root_factupos_pass');
      expect(info.internalHost).toBe('db');
    } finally {
      if (prevDbHost === undefined) delete process.env.DB_HOST;
      else process.env.DB_HOST = prevDbHost;
    }
  });

  it('extractComposeContainerNames extrae container_name del docker-compose.yml y excluye contenedores protegidos de ALpanel', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alpanel-compose-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'docker-compose.yml'),
        [
          'services:',
          '  db:',
          '    image: postgres:15-alpine',
          '    container_name: zapatoqueando-db',
          '  app:',
          '    image: zapatoqueando-server:latest',
          '    container_name: "zapatoqueando-server"',
          '  panel:',
          '    image: alpanel',
          '    container_name: alpanel_server',
        ].join('\n'),
        'utf-8'
      );

      const names = extractComposeContainerNames(tmpDir);
      expect(names).toEqual(['zapatoqueando-db', 'zapatoqueando-server']);
      expect(names).not.toContain('alpanel_server');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('syncDomainRoutePortsToProjectEnv sincroniza los puertos y el dominio configurados en Dominios & SSL hacia el archivo .env del proyecto', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'alpanel-portsync-'));
    const projDir = path.join(tmpRoot, 'API_SM');
    fs.mkdirSync(projDir, { recursive: true });

    try {
      fs.writeFileSync(
        path.join(projDir, '.env'),
        [
          'FRONTEND_PORT=5173',
          'BACKEND_PORT=8000',
          'DB_EXTERNAL_PORT=3307',
          'APP_DOMAIN=localhost',
          'ALLOWED_HOSTS=localhost,127.0.0.1,backend,tu_ip_o_dominio',
          'CSRF_TRUSTED_ORIGINS=http://localhost,https://localhost,http://tu_dominio',
          'VITE_BACKEND_PROXY=http://backend:8000',
        ].join('\n') + '\n',
        'utf-8'
      );

      syncDomainRoutePortsToProjectEnv(
        {
          domain: 'smdatos.sudoalexmar.tech',
          projectName: 'API_SM',
          frontendTarget: 'api_sm_frontend:5174',
          backendTarget: 'api_sm_django:8085',
        },
        tmpRoot,
        '/opt/alpanel'
      );

      upsertEnvFileVariables(projDir, { DB_EXTERNAL_PORT: '3310' });

      const envContent = fs.readFileSync(path.join(projDir, '.env'), 'utf-8');
      expect(envContent).toContain('FRONTEND_PORT=5174');
      expect(envContent).toContain('BACKEND_PORT=8085');
      expect(envContent).toContain('DB_EXTERNAL_PORT=3310');
      expect(envContent).toContain('APP_DOMAIN=smdatos.sudoalexmar.tech');
      expect(envContent).toContain(
        'ALLOWED_HOSTS=localhost,127.0.0.1,backend,smdatos.sudoalexmar.tech'
      );
      expect(envContent).toContain(
        'CSRF_TRUSTED_ORIGINS=http://localhost,https://localhost,http://smdatos.sudoalexmar.tech,https://smdatos.sudoalexmar.tech'
      );
      expect(envContent).toContain('VITE_BACKEND_PROXY=http://backend:8085');

      const diskAdapter = new FilesystemDiskAdapter();
      const extractedDomains = diskAdapter.extractDomains(
        projDir,
        {
          ALLOWED_HOSTS:
            'localhost,127.0.0.1,backend,api_sm_django,smdatos.sudoalexmar.tech',
        },
        '/opt/alpanel'
      );
      expect(extractedDomains).toEqual(['smdatos.sudoalexmar.tech']);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('ManageProjectCronjobsUseCase valida expresiones cron, persiste tareas y ejecuta en caliente', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alpanel-cron-'));
    const storeFile = path.join(tmpDir, 'cronjobs.json');
    const cronUseCase = new ManageProjectCronjobsUseCase(
      tmpDir,
      '/opt/alpanel',
      storeFile
    );

    try {
      const sampleDate = new Date(2026, 10, 4, 2, 15, 0); // 02:15
      expect(matchesCronExpression('*/5 * * * *', sampleDate)).toBe(true);
      expect(matchesCronExpression('15 2 * * *', sampleDate)).toBe(true);
      expect(matchesCronExpression('0 3 * * *', sampleDate)).toBe(false);

      const created = cronUseCase.saveProjectCronjob('FixMotor', {
        name: 'Laravel Scheduler',
        schedule: '*/5 * * * *',
        targetType: 'container',
        containerName: 'fixmotor_backend',
        command: 'php artisan schedule:run',
      });
      expect(created.id).toMatch(/^cron_/);
      expect(cronUseCase.listProjectCronjobs('FixMotor')).toHaveLength(1);

      const executed = await cronUseCase.runProjectCronjobNow(
        'FixMotor',
        created.id,
        [],
        async (cmd) => ({
          stdout: `Executed: ${cmd}`,
          stderr: '',
        })
      );
      expect(executed.lastStatus).toBe('ok');
      expect(executed.lastOutput).toContain('php artisan schedule:run');

      cronUseCase.deleteProjectCronjob('FixMotor', created.id);
      expect(cronUseCase.listProjectCronjobs('FixMotor')).toHaveLength(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('ManageProjectTerminalUseCase ejecuta comandos interactivos y preserva el directorio de trabajo (cwd)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alpanel-term-'));
    const termUseCase = new ManageProjectTerminalUseCase(tmpDir, '/opt/alpanel');

    try {
      const res = await termUseCase.executeTerminalCommand(
        'API_SM',
        {
          targetType: 'container',
          containerName: 'api_sm_backend',
          command: 'cd /app/backend && ls -1',
          cwd: '/app',
        },
        [],
        async () => ({
          stdout: 'manage.py\nrequirements.txt\n__ALPANEL_CWD_MARKER__:/app/backend\n',
          stderr: '',
        })
      );

      expect(res.success).toBe(true);
      expect(res.cwd).toBe('/app/backend');
      expect(res.output).toContain('manage.py');
      expect(res.output).not.toContain('__ALPANEL_CWD_MARKER__');

      const sqlRes = await termUseCase.executeTerminalCommand(
        'API_SM',
        {
          targetType: 'sql',
          containerName: 'api_sm_db',
          command: 'SHOW TABLES;',
        },
        [
          {
            name: 'API_SM',
            path: '/opt/projects/API_SM',
            status: 'running',
            stack: ['Django'],
            domains: [],
            hasEnvFile: true,
            hasComposeFile: true,
            git: {
              isRepo: true,
              branch: 'main',
              commitHash: '1234567',
              commitMessage: 'init',
              remoteUrl: '',
              behindCount: 0,
            },
            resources: { cpuPercent: 1, memoryBytes: 100, diskBytes: 100 },
            containers: [
              {
                id: 'db1',
                name: 'api_sm_db',
                serviceName: 'db',
                image: 'postgres:15-alpine',
                state: 'running',
                status: 'Up',
                cpuPercent: 0,
                memoryBytes: 0,
                memoryLimitBytes: 0,
                memoryPercent: 0,
                ports: [],
                role: 'database',
              },
            ],
            database: {
              hasDatabase: true,
              engine: 'PostgreSQL 15',
              containerName: 'api_sm_db',
              status: 'running',
              host: '127.0.0.1',
              internalHost: 'db',
              port: '5432',
              internalPort: '5432',
              database: 'sm_datos',
              username: 'postgres',
              password: 'secret',
              rootUsername: 'postgres',
              rootPassword: 'secret',
              connectionUrl: '',
              cliCommand: '',
            },
          },
        ],
        async (cmd) => ({
          stdout: `SQL Executed: ${cmd}\n public | auth_user | table | postgres`,
          stderr: '',
        })
      );

      expect(sqlRes.success).toBe(true);
      expect(sqlRes.targetLabel).toBe('sql:api_sm_db/sm_datos');
      expect(sqlRes.output).toContain('psql -P pager=off');
      expect(sqlRes.output).toContain('auth_user');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('ManageProjectErdUseCase construye el modelo DER / ERD con tablas, llaves primarias, foráneas y código Mermaid', async () => {
    const prismaSample = `
      model Role {
        id    Int    @id @default(autoincrement())
        code  String @unique
        users User[]
        @@map("roles")
      }
      model User {
        id     Int    @id @default(autoincrement())
        roleId Int    @map("role_id")
        role   Role   @relation(fields: [roleId], references: [id], onDelete: Cascade)
        @@map("users")
      }
    `;
    const erdFromPrisma = parsePrismaSchemaToErd(
      prismaSample,
      'ALpanel',
      'alpanel_db'
    );
    expect(erdFromPrisma.tables).toHaveLength(2);
    expect(erdFromPrisma.relations).toHaveLength(1);
    expect(erdFromPrisma.relations[0].sourceTable).toBe('users');
    expect(erdFromPrisma.relations[0].targetTable).toBe('roles');
    expect(erdFromPrisma.mermaidCode).toContain('erDiagram');

    const erdUseCase = new ManageProjectErdUseCase('/opt/projects', '/opt/alpanel');
    const liveErd = await erdUseCase.inspectProjectErd(
      'FixMotor',
      [
        {
          name: 'FixMotor',
          path: '/opt/projects/FixMotor',
          status: 'running',
          stack: ['Laravel'],
          domains: [],
          hasEnvFile: true,
          hasComposeFile: true,
          git: {
            isRepo: true,
            branch: 'main',
            commitHash: '1234567',
            commitMessage: 'init',
            remoteUrl: '',
            behindCount: 0,
          },
          resources: { cpuPercent: 1, memoryBytes: 100, diskBytes: 100 },
          containers: [],
          database: {
            hasDatabase: true,
            engine: 'MariaDB 11.4',
            containerName: 'fixmotor_db',
            status: 'running',
            host: '127.0.0.1',
            internalHost: 'db',
            port: '3306',
            internalPort: '3306',
            database: 'fixmotor',
            username: 'root',
            password: 'secret',
            rootUsername: 'root',
            rootPassword: 'secret',
            connectionUrl: '',
            cliCommand: '',
          },
        },
      ],
      async () => ({
        stdout: [
          'TBL|customers|InnoDB|45',
          'TBL|invoices|InnoDB|120',
          'COL|customers|id|bigint(20)|NO|PRI||auto_increment',
          'COL|customers|name|varchar(150)|NO|||',
          'COL|invoices|id|bigint(20)|NO|PRI||auto_increment',
          'COL|invoices|customer_id|bigint(20)|NO|MUL||',
          'FK|fk_invoices_customer|invoices|customer_id|customers|id|CASCADE|RESTRICT',
        ].join('\n'),
        stderr: '',
      })
    );

    expect(liveErd.source).toBe('live_db');
    expect(liveErd.tables).toHaveLength(2);
    expect(liveErd.relations).toHaveLength(1);
    expect(liveErd.relations[0].constraintName).toBe('fk_invoices_customer');
  });

  it('ManageProjectMicroservicesUseCase detecta arquitecturas de microservicios, submódulos y permite integrar selectivamente', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'alpanel-ms-test-'));
    const projDir = path.join(tmpRoot, 'Proveko');
    fs.mkdirSync(path.join(projDir, 'apps', 'srv-crm', 'ms-crm-directory'), {
      recursive: true,
    });
    fs.mkdirSync(
      path.join(projDir, 'apps', 'srv-invoicing', 'ms-invoicing-pos'),
      { recursive: true }
    );

    try {
      fs.writeFileSync(
        path.join(projDir, 'docker-compose.yml'),
        [
          'services:',
          '  db:',
          '    image: postgres:16-alpine',
          '    container_name: proveko_db',
          '  api-gateway:',
          '    image: proveko-cluster-node:latest',
          '    container_name: proveko_api_gateway',
          '    environment:',
          '      PROVEKO_NODE_ROLE: api-gateway',
          '      PORT: 4000',
          '  core-service:',
          '    image: proveko-cluster-node:latest',
          '    container_name: proveko_core_service',
          '    environment:',
          '      PROVEKO_NODE_ROLE: core-service',
          '      PORT: 4010',
          '  # Microservicio Independiente: ms:crm (Módulos: mod:crm-directory, mod:crm-loyalty)',
          '  ms-crm:',
          '    image: proveko-cluster-node:latest',
          '    container_name: proveko_ms_crm',
          '    environment:',
          '      PROVEKO_NODE_ROLE: ms-host-runner',
          '      PORT: 4101',
          '  ms-invoicing:',
          '    image: proveko-cluster-node:latest',
          '    container_name: proveko_ms_invoicing',
          '    environment:',
          '      PROVEKO_NODE_ROLE: ms-host-runner',
          '      PORT: 4103',
          '  ms-hotel:',
          '    image: proveko-cluster-node:latest',
          '    container_name: proveko_ms_hotel',
          '    environment:',
          '      PROVEKO_NODE_ROLE: ms-host-runner',
          '      PORT: 4105',
        ].join('\n'),
        'utf-8'
      );

      const msUseCase = new ManageProjectMicroservicesUseCase(
        tmpRoot,
        '/opt/alpanel'
      );
      const initial = msUseCase.detectMicroservicesInDirectory(projDir, []);
      expect(initial.isMicroservicesArchitecture).toBe(true);
      expect(initial.coreServices.map((c) => c.serviceName)).toEqual([
        'db',
        'api-gateway',
        'core-service',
      ]);
      expect(initial.microservices.map((m) => m.serviceName)).toEqual([
        'ms-crm',
        'ms-invoicing',
        'ms-hotel',
      ]);
      expect(initial.microservices[0].subModules).toContain(
        'mod:crm-directory'
      );

      // Integrar selectivamente solo ms-crm y ms-invoicing (excluyendo ms-hotel)
      const afterSave = msUseCase.saveSelectionToProjectDir(projDir, [
        'ms-crm',
        'ms-invoicing',
      ]);
      expect(afterSave.enabledMicroservicesCount).toBe(2);
      expect(afterSave.enabledServiceNames).toEqual([
        'ms-crm',
        'ms-invoicing',
      ]);

      const targets = msUseCase.getComposeTargetServicesForUp(projDir);
      expect(targets.isPartialSelection).toBe(true);
      expect(targets.activeComposeServices).toEqual([
        'db',
        'api-gateway',
        'core-service',
        'ms-crm',
        'ms-invoicing',
      ]);
      expect(targets.disabledComposeServices).toEqual(['ms-hotel']);

      const envText = fs.readFileSync(path.join(projDir, '.env'), 'utf-8');
      expect(envText).toContain('ENABLED_MICROSERVICES=ms-crm,ms-invoicing');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('extractComposePortTopology y syncDomainRoutePortsToProjectEnv preservan intactos los contenedores con puerto interno fijo (${WEB_PORT:-8094}:8000)', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'alpanel-fixed-port-'));
    const projDir = path.join(tmpRoot, 'VoicePlatform');
    fs.mkdirSync(projDir, { recursive: true });

    const composeYaml = [
      'services:',
      '  postgres:',
      '    image: postgres:16-alpine',
      '    container_name: voice-postgres',
      '  tunnel:',
      '    build: ./server',
      '    container_name: voice-tunnel',
      '    ports:',
      '      - "${TUNNEL_SSH_PORT:-2224}:2224"',
      '  web:',
      '    build: ./server',
      '    container_name: voice-web',
      '    ports:',
      '      - "${WEB_PORT:-8094}:8000"',
    ].join('\n');

    try {
      fs.writeFileSync(path.join(projDir, 'docker-compose.yml'), composeYaml, 'utf-8');
      fs.writeFileSync(
        path.join(projDir, '.env'),
        ['WEB_PORT=8094', 'ALLOWED_ORIGINS='].join('\n') + '\n',
        'utf-8'
      );

      const topology = extractComposePortTopology(composeYaml);
      expect(topology.fixedInternalPortsByContainer.get('voice-web')).toEqual(['8000']);
      expect(topology.dynamicInternalPortVars.size).toBe(0);
      expect(topology.externalPortVars).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            varName: 'WEB_PORT',
            defaultHostPort: 8094,
            fixedInternalPort: '8000',
            containerName: 'voice-web',
          }),
        ])
      );

      syncDomainRoutePortsToProjectEnv(
        {
          domain: 'voice.example.org',
          projectName: 'VoicePlatform',
          frontendTarget: 'voice-web:8000',
        },
        tmpRoot,
        '/opt/alpanel'
      );

      const envAfter = fs.readFileSync(path.join(projDir, '.env'), 'utf-8');
      expect(envAfter).toContain('WEB_PORT=8094');
      expect(envAfter).toContain('https://voice.example.org');
      expect(envAfter).not.toMatch(/^PORT=/m);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});


