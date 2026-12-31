import { randomUUID } from 'node:crypto';
import {
    findMachineSetupBlockingObservationV1, MachineAdministratorEstablishFrameSchema,
    MachineEffectInternalRecordSchema, readMachineSetupEffectPlanV1, type MachineAdministratorEstablishFrame,
    type MachineEffectInternalRequest,
} from '@happier-dev/cli-common/machineSetup';
import { SystemTaskExecutionError, type InteractiveSystemTaskContext, type InteractiveSystemTaskPromptRequest } from '@happier-dev/cli-common/systemTasks';
import { ManagedMachineBootstrapEstablishPromptV1Schema, type ActionOperationDomainRefV1 } from '@happier-dev/protocol/actions/operations/v1';
import { sameStrictJsonValue } from '@happier-dev/protocol/json/strictJsonValue';
import type { MachineRecipeStepV1, MachineSetupBootstrapBasisV1 } from '@happier-dev/protocol/machines/setup/machineRecipeV1';

export type ManagedBootstrapTaskPrompt = NonNullable<NonNullable<Extract<ActionOperationDomainRefV1,
    { kind: 'managedMachine' }>['bootstrapTask']>['prompt']>;

export function projectManagedBootstrapPrompt(request: InteractiveSystemTaskPromptRequest): ManagedBootstrapTaskPrompt {
    const { kind, message, data } = request;
    if (kind !== 'administrator.establish') return { kind, message };
    const identity = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    return ManagedMachineBootstrapEstablishPromptV1Schema.parse({
        kind, message,
        promptId: 'promptId' in identity ? identity.promptId : undefined,
        administratorUsername: 'administratorUsername' in identity ? identity.administratorUsername : undefined,
    });
}

type RunEffect = (request: Readonly<{ input: string; signal?: AbortSignal }>) =>
    Promise<Readonly<{ status: number; stdout: string }>>;

function readEffectResult(stdout: string) {
    const line = stdout.trimEnd().split('\n').at(-1);
    if (!line) return null;
    try {
        const record = MachineEffectInternalRecordSchema.safeParse(JSON.parse(line));
        return record.success && record.data.type === 'result' ? record.data.result : null;
    } catch { return null; }
}

/** The guest checks account state and owns every native effect. The task holds only its one-use answer. */
export async function runManagedAdministratorBootstrap(params: Readonly<{
    ctx: Pick<InteractiveSystemTaskContext, 'prompt' | 'signal'>;
    basis: MachineSetupBootstrapBasisV1;
    username: string;
    runEffect: RunEffect;
}>): Promise<void> {
    const { ctx, basis, username, runEffect } = params;
    const step = { id: 'administrator', kind: 'user', username, locked: false } satisfies MachineRecipeStepV1;
    const steps = [step];
    const unavailable = () => new SystemTaskExecutionError('administrator_establishment_unavailable',
        'The guest could not confirm administrator setup.');
    const outcomeUnknown = () => new SystemTaskExecutionError('action_outcome_unknown',
        'The guest did not confirm the administrator setup outcome.');
    const execute = async (request: MachineEffectInternalRequest, credential?: MachineAdministratorEstablishFrame) => {
        ctx.signal?.throwIfAborted();
        try {
            const input = JSON.stringify(request) + '\n' + (credential === undefined ? '' : JSON.stringify(credential) + '\n');
            const result = await runEffect({ input, signal: ctx.signal });
            return { status: result.status, effect: readEffectResult(result.stdout) };
        } catch {
            ctx.signal?.throwIfAborted();
            // The transport may attach its input or remote stderr to an error.
            throw request.mode === 'apply' ? outcomeUnknown() : unavailable();
        }
    };
    const checked = await execute({ v: 1, mode: 'check', basis, steps });
    const plan = checked.status === 0 && checked.effect?.status === 'checked' && 'plan' in checked.effect
        ? readMachineSetupEffectPlanV1(checked.effect.plan) : null;
    if (!plan || !sameStrictJsonValue(plan.basis, basis) || !sameStrictJsonValue(plan.steps, steps)
        || findMachineSetupBlockingObservationV1(plan)) throw unavailable();
    const account = plan.nativeFacts[0]!;
    if (account.status === 'satisfied' && account.facts.present === true && Number(account.facts.uid) > 0) return;
    if (account.facts.present !== false) throw unavailable();

    const administrator = { stepId: step.id, username };
    const answer = await ctx.prompt({
        kind: 'administrator.establish',
        message: `Set the password for the new administrator ${username}`,
        data: { promptId: randomUUID(), administratorUsername: username },
    });
    const frame = MachineAdministratorEstablishFrameSchema.safeParse({
        type: 'administrator.establish', operationId: basis.operationId, planDigest: plan.planDigest,
        ...administrator, password: answer && typeof answer === 'object' && 'password' in answer ? answer.password : undefined,
    });
    if (!frame.success) throw new SystemTaskExecutionError('invalid_params', 'An administrator password is required.');
    try {
        const applied = await execute({ v: 1, mode: 'apply', plans: [{ plan }], administrator }, frame.data);
        if (!applied.effect || applied.effect.status === 'outcome_unknown') throw outcomeUnknown();
        if (applied.status !== 0 || applied.effect?.status !== 'applied') throw unavailable();
    } finally { frame.data.password = ''; }
}
