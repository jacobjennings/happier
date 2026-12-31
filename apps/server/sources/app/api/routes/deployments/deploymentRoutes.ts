import { z } from 'zod/mini';
import {
    DeploymentEnvironmentGetInputV1Schema, DeploymentEnvironmentGetResultV1Schema, DeploymentIdentifierV1Schema,
} from '@happier-dev/protocol/deployments/deploymentActionsV1';
import { readDeploymentEnvironment } from '@/app/deployments/deploymentEnvironmentRead';
import { readTeamOperationAuthenticationFromRequest } from '@/app/teams/actorContext';
import type { Fastify } from '../../types';

/** Home's Environment metadata receiver; Artifact bytes stay with the Artifact reader. */
export function deploymentRoutes(app: Fastify): void {
    const resultSchema = DeploymentEnvironmentGetResultV1Schema;
    app.get('/v1/deployments/environments/:environmentId', {
        preHandler: app.authenticate, config: { allowApiToken: true }, attachValidation: true,
        schema: {
            params: z.strictObject({ environmentId: DeploymentIdentifierV1Schema }),
            querystring: z.extend(z.omit(DeploymentEnvironmentGetInputV1Schema, { environmentId: true }), {
                includeRetainedTargetLinkCleanup: z.optional(z.pipe(z.literal('true'), z.transform(() => true as const))),
            }),
            response: { 200: resultSchema, 400: resultSchema, 404: resultSchema, 409: resultSchema, 501: resultSchema },
        },
    }, async (request, reply) => {
        if (request.validationError) return reply.code(400).send({ ok: false, error: 'deployment_invalid' });
        const input = { ...request.query, ...request.params };
        const admission = request.externalActionExecutionAuthorizationBinding?.registryAppUpdateAdmission;
        const demand = admission?.environments.find(item => item.environmentId === input.environmentId);
        if (admission && !demand) return reply.code(404).send({ ok: false, error: 'deployment_unavailable' });
        const result = await readDeploymentEnvironment(input, {
            accountId: request.userId, serverId: input.serverId,
            authentication: readTeamOperationAuthenticationFromRequest(request),
        }, demand?.expectedRevision);
        const status = result.ok ? 200 : result.error === 'deployment_conflict' ? 409
            : result.error === 'unsupported_action' ? 501 : 404;
        return reply.code(status).send(result);
    });
}
