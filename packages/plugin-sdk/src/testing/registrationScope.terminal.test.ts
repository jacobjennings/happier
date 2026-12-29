import { describe, expect, it, vi } from 'vitest';

import type { AgentTerminalSurface } from '../agentRuntime/index.js';
import type { AgentRuntimeFactory } from '../agentRuntime/index.js';
import { createPluginRegistrationScope } from '../host/registration/index.js';

const factory = (async () => ({
    sessions: {
        open: async () => { throw new Error('not invoked'); },
    },
})) as AgentRuntimeFactory;

function scope(requiredFields: readonly ('terminal' | 'factory')[] = ['terminal']) {
    return createPluginRegistrationScope({
        pluginId: 'acme.terminal',
        target: { realm: 'daemon' },
        rights: [{ family: 'agents', localId: 'assistant', target: { realm: 'daemon' }, requiredFields }],
    });
}

describe('Agent terminal registration staging', () => {
    it('captures and binds the terminal launch resolver on the live receiver at commit', async () => {
        const committedResolver = vi.fn(function (this: { executable: string }) {
            return { argv: [this.executable] };
        });
        const authorOnly = vi.fn();
        const unknownAccessor = vi.fn(() => 'unread');
        class TerminalSurfaceRuntime {
            executable = 'fixture-terminal';
            readonly authorOnly = authorOnly;
            resolveLaunch = committedResolver;
        }
        const terminal = new TerminalSurfaceRuntime();
        Object.defineProperty(terminal, 'unknownAccessor', {
            configurable: true,
            enumerable: true,
            get: unknownAccessor,
        });
        const registrationScope = scope();
        registrationScope.api.agents.registerTerminal('assistant', terminal);
        const [registration] = registrationScope.commit();
        if (registration?.family !== 'agents' || !registration.value.terminal) {
            throw new Error('Expected committed Agent terminal contribution');
        }
        terminal.executable = 'updated-terminal';
        const replacement = vi.fn(() => ({ argv: ['replacement'] }));
        terminal.resolveLaunch = replacement;

        expect(await registration.value.terminal.resolveLaunch({} as never))
            .toEqual({ argv: ['updated-terminal'] });
        expect(registration.value.terminal).not.toHaveProperty('authorOnly');
        expect(registration.value.terminal).not.toHaveProperty('unknownAccessor');
        expect(committedResolver).toHaveBeenCalledOnce();
        expect(replacement).not.toHaveBeenCalled();
        expect(authorOnly).not.toHaveBeenCalled();
        expect(unknownAccessor).not.toHaveBeenCalled();
    });

    it('rejects duplicate and malformed terminal ownership for one Agent registration', () => {
        const registrationScope = scope();
        const terminal: AgentTerminalSurface = { resolveLaunch: () => ({ argv: ['fixture'] }) };
        registrationScope.api.agents.registerTerminal('assistant', terminal);

        expect(() => registrationScope.api.agents.registerTerminal('assistant', terminal))
            .toThrow(/duplicate Agent terminal contribution/iu);

        const malformed = scope();
        malformed.api.agents.registerTerminal('assistant', { resolveLaunch: null } as unknown as AgentTerminalSurface);
        expect(() => malformed.commit()).toThrow(/invalid 'agents\/assistant' runtime/iu);
    });

    it('enforces the declared terminal registration right at commit', () => {
        const missingTerminal = scope(['factory', 'terminal']);
        missingTerminal.api.agents.register('assistant', factory);
        expect(() => missingTerminal.commit()).toThrow(/missing Agent terminal contribution/iu);

        const undeclaredScope = scope([]);
        undeclaredScope.api.agents.registerTerminal('assistant', {
            resolveLaunch: () => ({ argv: ['fixture'] }),
        });
        expect(() => undeclaredScope.commit()).toThrow(/undeclared Agent terminal contribution/iu);
    });
});
