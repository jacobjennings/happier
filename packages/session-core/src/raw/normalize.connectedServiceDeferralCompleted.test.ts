import { describe, expect, it } from 'vitest';

import { normalizeRawMessage } from './normalize.js';

describe('normalizeRawMessage connected-service-account-switch-deferral-completed', () => {
    it('preserves explicit persisted 0.2 timeout outcomes on top-level event records', () => {
        const proceeded = normalizeRawMessage('msg-deferral-proceeded', null, 1000, {
            role: 'agent',
            content: {
                type: 'event',
                id: 'evt-deferral-proceeded',
                data: {
                    type: 'connected-service-account-switch-deferral-completed',
                    policy: 'defer_until_turn_boundary',
                    reason: 'aborted_after_timeout',
                    outcome: 'proceeded',
                },
            },
        });
        expect(proceeded).toMatchObject({
            role: 'event',
            content: {
                type: 'connected-service-account-switch-deferral-completed',
                policy: 'defer_until_turn_boundary',
                reason: 'aborted_after_timeout',
                outcome: 'proceeded',
            },
        });

        const cancelled = normalizeRawMessage('msg-deferral-cancelled', null, 1001, {
            role: 'agent',
            content: {
                type: 'event',
                id: 'evt-deferral-cancelled',
                data: {
                    type: 'connected-service-account-switch-deferral-completed',
                    policy: 'defer_until_turn_boundary',
                    reason: 'aborted_after_timeout',
                    outcome: 'cancelled',
                },
            },
        });
        expect(cancelled).toMatchObject({
            role: 'event',
            content: {
                type: 'connected-service-account-switch-deferral-completed',
                policy: 'defer_until_turn_boundary',
                reason: 'aborted_after_timeout',
                outcome: 'cancelled',
            },
        });

        const skippedAfterTimeout = normalizeRawMessage(
            'msg-deferral-skipped-timeout',
            'connected-service-account-switch-deferral-completed:defer_until_turn_boundary:aborted_after_timeout:skipped',
            1002,
            {
                role: 'agent',
                content: {
                    type: 'event',
                    id: 'connected-service-account-switch-deferral-completed:defer_until_turn_boundary:aborted_after_timeout:skipped',
                    data: {
                        type: 'connected-service-account-switch-deferral-completed',
                        policy: 'defer_until_turn_boundary',
                        reason: 'aborted_after_timeout',
                        outcome: 'skipped',
                    },
                },
            },
        );
        expect(skippedAfterTimeout).toMatchObject({
            role: 'event',
            content: {
                type: 'connected-service-account-switch-deferral-completed',
                policy: 'defer_until_turn_boundary',
                reason: 'aborted_after_timeout',
                outcome: 'skipped',
            },
        });

        const skippedAtBoundary = normalizeRawMessage(
            'msg-deferral-skipped-boundary',
            'connected-service-account-switch-deferral-completed:defer_until_turn_boundary:completed_at_boundary:skipped',
            1003,
            {
                role: 'agent',
                content: {
                    type: 'event',
                    id: 'connected-service-account-switch-deferral-completed:defer_until_turn_boundary:completed_at_boundary:skipped',
                    data: {
                        type: 'connected-service-account-switch-deferral-completed',
                        policy: 'defer_until_turn_boundary',
                        reason: 'completed_at_boundary',
                        outcome: 'skipped',
                    },
                },
            },
        );
        expect(skippedAtBoundary).toMatchObject({
            role: 'event',
            content: {
                type: 'connected-service-account-switch-deferral-completed',
                policy: 'defer_until_turn_boundary',
                reason: 'completed_at_boundary',
                outcome: 'skipped',
            },
        });
    });

    it('keeps historical timeout records with omitted outcome readable without inventing an outcome', () => {
        const historical = normalizeRawMessage('msg-deferral-historical', null, 1002, {
            role: 'agent',
            content: {
                type: 'event',
                id: 'evt-deferral-historical',
                data: {
                    type: 'connected-service-account-switch-deferral-completed',
                    policy: 'defer_until_idle',
                    reason: 'aborted_after_timeout',
                },
            },
        });
        expect(historical).toMatchObject({
            role: 'event',
            content: {
                type: 'connected-service-account-switch-deferral-completed',
                policy: 'defer_until_idle',
                reason: 'aborted_after_timeout',
            },
        });
        if (!historical || historical.role !== 'event' || historical.content.type !== 'connected-service-account-switch-deferral-completed') {
            throw new Error('expected normalized deferral completion event');
        }
        expect(historical.content.outcome).toBeUndefined();
    });

    it('preserves outcome through storedAgentEventSchema on ACP-wrapped event records', () => {
        const acpProceeded = normalizeRawMessage('msg-deferral-acp-proceeded', null, 1003, {
            role: 'agent',
            content: {
                type: 'acp',
                agentId: 'codex',
                data: {
                    type: 'event',
                    data: {
                        type: 'connected-service-account-switch-deferral-completed',
                        policy: 'defer_until_turn_boundary',
                        reason: 'aborted_after_timeout',
                        outcome: 'proceeded',
                    },
                },
            },
        });
        expect(acpProceeded).toMatchObject({
            role: 'event',
            content: {
                type: 'connected-service-account-switch-deferral-completed',
                policy: 'defer_until_turn_boundary',
                reason: 'aborted_after_timeout',
                outcome: 'proceeded',
            },
        });

        const acpSkipped = normalizeRawMessage('msg-deferral-acp-skipped', null, 1004, {
            role: 'agent',
            content: {
                type: 'acp',
                agentId: 'codex',
                data: {
                    type: 'event',
                    data: {
                        type: 'connected-service-account-switch-deferral-completed',
                        policy: 'defer_until_turn_boundary',
                        reason: 'aborted_after_timeout',
                        outcome: 'skipped',
                    },
                },
            },
        });
        expect(acpSkipped).toMatchObject({
            role: 'event',
            content: {
                type: 'connected-service-account-switch-deferral-completed',
                policy: 'defer_until_turn_boundary',
                reason: 'aborted_after_timeout',
                outcome: 'skipped',
            },
        });
    });
});
