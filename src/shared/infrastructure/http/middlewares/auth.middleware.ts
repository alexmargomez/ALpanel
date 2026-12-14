import { FastifyReply, FastifyRequest } from 'fastify';
import { managePermissionsUseCase } from '../../../../modules/permissions/application/use-cases/manage-permissions.use-case';
import { manageAuditLogsUseCase } from '../../../../modules/security/application/use-cases/manage-audit-logs.use-case';

export interface JwtUserPayload {
  id: number;
  username: string;
  role: string;
  roleId?: number | null;
}

export function extractRequestClientIp(request: FastifyRequest): string {
  const xff = request.headers?.['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  const xri = request.headers?.['x-real-ip'];
  if (typeof xri === 'string' && xri.trim()) {
    return xri.trim();
  }
  return request.ip || '';
}

export async function authenticate(
  request: FastifyRequest,
  reply: FastifyReply
) {
  try {
    await request.jwtVerify();
    manageAuditLogsUseCase.registerTrustedIp(extractRequestClientIp(request));
  } catch {
    return reply
      .code(401)
      .send({ error: 'No autorizado. Inicia sesión nuevamente.' });
  }
}

export function requirePermission(
  moduleCode: string,
  actionOrService = 'view'
) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const user = request.user as JwtUserPayload | undefined;
    if (!user || !user.id) {
      return reply.code(401).send({ error: 'Sesión inválida.' });
    }

    if (user.role === 'superadmin' || user.username === 'superadmin') {
      return;
    }

    const allowed = await managePermissionsUseCase.checkUserPermission(
      user.id,
      moduleCode,
      actionOrService
    );
    if (!allowed) {
      return reply.code(403).send({
        error: `Acceso denegado (403): Tu rol (${user.role}) no tiene habilitado el servicio o módulo [${actionOrService !== 'view' ? actionOrService : moduleCode}].`,
      });
    }
  };
}
