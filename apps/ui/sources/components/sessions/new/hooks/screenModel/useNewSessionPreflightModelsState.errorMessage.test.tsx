import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushHookEffects, renderHook } from '@/dev/testkit';
import { getAgentCore } from '@/agents/catalog/catalog';
import { resetDynamicModelProbeCacheForTests } from '@/sync/domains/models/dynamicModelProbeCache';
import { t } from '@/text';
import { useNewSessionPreflightModelsState } from './useNewSessionPreflightModelsState';

const { machineCapabilitiesInvokeMock, cliDetection } = vi.hoisted(() => ({
    machineCapabilitiesInvokeMock: vi.fn(),
    cliDetection: {
        calls: [] as Array<{ machineId: string | null; options: Record<string, unknown> | undefined }>,
        available: null as boolean | null,
        authState: null as 'logged_in' | 'logged_out' | 'unknown' | null,
        refresh: vi.fn(),
    },
}));

vi.mock('@/sync/ops/capabilities', () => ({ machineCapabilitiesInvoke: machineCapabilitiesInvokeMock }));
// The daemon capability RPC is the system boundary; the hook's own diagnosis logic runs for real.
vi.mock('@/hooks/auth/useCLIDetection', () => ({
    useCLIDetection: (machineId: string | null, options?: Record<string, unknown>) => {
        cliDetection.calls.push({ machineId, options });
        return {
            available: { gemini: cliDetection.available },
            authStatus: { gemini: cliDetection.authState ? { state: cliDetection.authState, checkedAt: 1 } : null },
            refresh: cliDetection.refresh,
        };
    },
}));

const cli = t(getAgentCore('gemini').displayNameKey);

async function renderGemini(options: { probeSucceeds?: boolean; profileId?: string } = {}) {
    machineCapabilitiesInvokeMock.mockReset();
    resetDynamicModelProbeCacheForTests();
    machineCapabilitiesInvokeMock.mockResolvedValue(options.probeSucceeds
        ? { supported: true, response: { ok: true, result: { availableModels: [{ id: 'gemini-x', name: 'Gemini X' }], supportsFreeform: true } } }
        : { supported: false, reason: 'error' });
    const hook = await renderHook(() => useNewSessionPreflightModelsState({
        backendTarget: { kind: 'builtInAgent', agentId: 'gemini' },
        selectedMachineId: 'machine-1',
        capabilityServerId: 'server-1',
        cwd: '/repo',
        ...(options.profileId ? { profileId: options.profileId } : {}),
    }));
    await flushHookEffects();
    return hook;
}

describe('useNewSessionPreflightModelsState (failure reason)', () => {
    beforeEach(() => {
        cliDetection.calls.length = 0;
        cliDetection.available = null;
        cliDetection.authState = null;
        cliDetection.refresh.mockReset();
    });

    it('names a CLI that is not installed on the machine', async () => {
        cliDetection.available = false;
        const hook = await renderGemini();

        expect(hook.getCurrent().probe.error).toBe(true);
        expect(hook.getCurrent().probe.errorMessage).toBe(t('newSession.profileAvailability.cliNotDetected', { cli }));
        await hook.unmount();
    });

    it('asks for sign-in when the installed CLI is signed out on the machine', async () => {
        cliDetection.available = true;
        cliDetection.authState = 'logged_out';
        const hook = await renderGemini();

        expect(hook.getCurrent().probe.errorMessage).toBe(t('modelPickerOverlay.cliSignInRequired', { cli }));
        await hook.unmount();
    });

    it('still reports a failure for an installed CLI whose sign-in state is unknown', async () => {
        cliDetection.available = true;
        cliDetection.authState = 'unknown';
        const hook = await renderGemini();

        expect(hook.getCurrent().probe.error).toBe(true);
        expect(hook.getCurrent().probe.errorMessage).toBe(t('modelPickerOverlay.loadModelsFailed'));
        await hook.unmount();
    });

    it('does not blame the machine sign-in when a profile supplies the credentials', async () => {
        cliDetection.available = true;
        cliDetection.authState = 'logged_out';
        const hook = await renderGemini({ profileId: 'profile-1' });

        expect(hook.getCurrent().probe.errorMessage).toBe(t('modelPickerOverlay.loadModelsFailed'));
        expect(cliDetection.calls.some((call) => call.options?.includeLoginStatus === true)).toBe(false);
        await hook.unmount();
    });

    it('does not inspect the CLI while model discovery is healthy', async () => {
        cliDetection.available = false;
        const hook = await renderGemini({ probeSucceeds: true });

        expect(hook.getCurrent().probe.error).toBe(false);
        expect(hook.getCurrent().probe.errorMessage).toBeUndefined();
        expect(cliDetection.calls.every((call) => call.machineId === null)).toBe(true);
        await hook.unmount();
    });
});
