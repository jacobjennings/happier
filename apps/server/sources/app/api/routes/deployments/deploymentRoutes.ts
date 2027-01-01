import { z } from 'zod/mini';
import {
    DeploymentEnvironmentGetInputV1Schema, DeploymentEnvironmentGetResultV1Schema, DeploymentIdentifierV1Schema,
    DeploymentEnvironmentListResultV1Schema, DeploymentReceiptListResultV1Schema, DeploymentDomainListResultV1Schema,
} from '@happier-dev/protocol/deployments/deploymentActionsV1';
import { listDeploymentDomains, listDeploymentReceipts, listSourceDeploymentEnvironments, readDeploymentEnvironment } from '@/app/deployments/deploymentEnvironmentRead';
import { readTeamOperationAuthenticationFromRequest } from '@/app/teams/actorContext';
import type { Fastify } from '../../types';

const optionalTrue = z.optional(z.pipe(z.literal('true'), z.transform(() => true as const)));
const inventoryPageQuery = {
    serverId: DeploymentIdentifierV1Schema,
    cursor: z.optional(DeploymentIdentifierV1Schema),
    limit: z.optional(z.coerce.number().check(z.int(), z.positive())),
};
const environmentParams = z.strictObject({ environmentId: DeploymentIdentifierV1Schema });

function inventoryReader(request: Parameters<typeof readTeamOperationAuthenticationFromRequest>[0] & { userId: string }, serverId: string) {
    return { accountId: request.userId, serverId, authentication: readTeamOperationAuthenticationFromRequest(request) };
}

/** Home's Environment metadata receiver; Artifact bytes stay with the Artifact reader. */
export function deploymentRoutes(app: Fastify): void {
    const environments = DeploymentEnvironmentListResultV1Schema;
    app.get('/v1/deployments/environments', {
        preHandler: app.authenticate, attachValidation: true,
        schema: { querystring: z.strictObject({ ...inventoryPageQuery, projectSourceId: DeploymentIdentifierV1Schema, includeDeleted: optionalTrue }),
            response: { 200: environments, 400: environments, 404: environments } },
    }, async (request, reply) => {
        if (request.validationError) return reply.code(400).send({ ok: false, error: 'deployment_invalid' });
        const result = await listSourceDeploymentEnvironments(request.query, inventoryReader(request, request.query.serverId));
        return reply.code(result.ok ? 200 : 404).send(result);
    });

    const receipts = DeploymentReceiptListResultV1Schema;
    app.get('/v1/deployments/environments/:environmentId/deployments', {
        preHandler: app.authenticate, attachValidation: true,
        schema: { params: environmentParams, querystring: z.strictObject({ ...inventoryPageQuery, inProgressOnly: optionalTrue }),
            response: { 200: receipts, 400: receipts, 404: receipts } },
    }, async (request, reply) => {
        if (request.validationError) return reply.code(400).send({ ok: false, error: 'deployment_invalid' });
        const result = await listDeploymentReceipts({ ...request.query, ...request.params }, inventoryReader(request, request.query.serverId));
        return reply.code(result.ok ? 200 : 404).send(result);
    });

    const domains = DeploymentDomainListResultV1Schema;
    app.get('/v1/deployments/environments/:environmentId/domains', {
        preHandler: app.authenticate, attachValidation: true,
        schema: { params: environmentParams, querystring: z.strictObject(inventoryPageQuery),
            response: { 200: domains, 400: domains, 404: domains } },
    }, async (request, reply) => {
        if (request.validationError) return reply.code(400).send({ ok: false, error: 'deployment_invalid' });
        const result = await listDeploymentDomains({ ...request.query, ...request.params }, inventoryReader(request, request.query.serverId));
        return reply.code(result.ok ? 200 : 404).send(result);
    });

    const resultSchema = DeploymentEnvironmentGetResultV1Schema;
    app.get('/v1/deployments/environments/:environmentId', {
        preHandler: app.authenticate, config: { allowApiToken: true }, attachValidation: true,
        schema: {
            params: environmentParams,
            querystring: z.extend(z.omit(DeploymentEnvironmentGetInputV1Schema, { environmentId: true }), {
                includeRetainedTargetLinkCleanup: optionalTrue,
            }),
            response: { 200: resultSchema, 400: resultSchema, 404: resultSchema, 409: resultSchema, 501: resultSchema },
        },
    }, async (request, reply) => {
        if (request.validationError) return reply.code(400).send({ ok: false, error: 'deployment_invalid' });
        const input = { ...request.query, ...request.params };
        const admission = request.externalActionExecutionAuthorizationBinding?.registryAppUpdateAdmission;
        const demand = admission?.environments.find(item => item.environmentId === input.environmentId);
        if (admission && !demand) return reply.code(404).send({ ok: false, error: 'deployment_unavailable' });
        const result = await readDeploymentEnvironment(input, inventoryReader(request, input.serverId), demand?.expectedRevision);
        const status = result.ok ? 200 : result.error === 'deployment_conflict' ? 409
            : result.error === 'unsupported_action' ? 501 : 404;
        return reply.code(status).send(result);
    });
}
