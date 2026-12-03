import fs from 'fs';
import os from 'os';
import path from 'path';
import { manageAuditLogsUseCase } from '../../src/modules/security/application/use-cases/manage-audit-logs.use-case';
import { CaddyProxyAdapter } from '../../src/modules/domains/infrastructure/adapters/caddy-proxy.adapter';
import { serverSurvivalGuardianService } from '../../src/shared/infrastructure/services/server-survival-guardian.service';

describe('24/7 Server Survival Guardian & Edge Caddy IP Blocking', () => {
  let tmpDataDir: string;
  const origDataDir = process.env.PANEL_DATA_DIR;
  const origCaddyPath = process.env.CADDYFILE_PATH;

  beforeEach(() => {
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alpanel-guardian-test-'));
    process.env.PANEL_DATA_DIR = tmpDataDir;
    process.env.CADDYFILE_PATH = path.join(tmpDataDir, 'Caddyfile');
    manageAuditLogsUseCase.clearAllBlockedIps();
  });

  afterEach(() => {
    manageAuditLogsUseCase.clearAllBlockedIps();
    if (origDataDir === undefined) delete process.env.PANEL_DATA_DIR;
    else process.env.PANEL_DATA_DIR = origDataDir;
    if (origCaddyPath === undefined) delete process.env.CADDYFILE_PATH;
    else process.env.CADDYFILE_PATH = origCaddyPath;
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  });

  it('blocks attacking IPs in Shield and injects @alpanel_blocked abort rules in Caddyfile across hosted projects', async () => {
    manageAuditLogsUseCase.blockIp('198.51.100.77', 600, 'Bot flood test');
    expect(manageAuditLogsUseCase.getActiveBlockedIpList()).toContain(
      '198.51.100.77'
    );

    const decision = manageAuditLogsUseCase.evaluateRequest('198.51.100.77', '/api');
    expect(decision.allowed).toBe(false);
    expect(decision.statusCode).toBe(429);

    const adapter = new CaddyProxyAdapter();
    const caddyfile = await adapter.generateCaddyfile([
      {
        id: '1',
        domain: 'api.ejemplo.com',
        projectName: 'api_sm',
        frontendTarget: 'api_sm_web:8000',
        apiPathPrefix: '/api/*',
        backendTarget: '',
        sslEnabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);

    expect(caddyfile).toContain('@alpanel_blocked remote_ip 198.51.100.77');
    expect(caddyfile).toContain('abort @alpanel_blocked');

    manageAuditLogsUseCase.unblockIp('198.51.100.77');
    const cleanCaddyfile = await adapter.generateCaddyfile([
      {
        id: '1',
        domain: 'api.ejemplo.com',
        projectName: 'api_sm',
        frontendTarget: 'api_sm_web:8000',
        apiPathPrefix: '/api/*',
        backendTarget: '',
        sslEnabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    expect(cleanCaddyfile).not.toContain('@alpanel_blocked');
  });

  it('exposes active guardian status cleanly', () => {
    const status = serverSurvivalGuardianService.getStatus();
    expect(Array.isArray(status.throttledContainers)).toBe(true);
    expect(Array.isArray(status.recentEvents)).toBe(true);
  });
});
