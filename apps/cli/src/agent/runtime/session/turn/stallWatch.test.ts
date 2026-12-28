import { describe, expect, it } from 'vitest';

import {
    buildTurnStallNoticeSessionEvent,
    DEFAULT_TURN_STALL_WARN_MS,
    readTurnStallWarnThresholdMs,
} from './stallWatch';

describe('readTurnStallWarnThresholdMs', () => {
    it('defaults to 15 minutes when the env value is absent or unparsable', () => {
        expect(DEFAULT_TURN_STALL_WARN_MS).toBe(15 * 60_000);
        expect(readTurnStallWarnThresholdMs(undefined)).toBe(DEFAULT_TURN_STALL_WARN_MS);
        expect(readTurnStallWarnThresholdMs('')).toBe(DEFAULT_TURN_STALL_WARN_MS);
        expect(readTurnStallWarnThresholdMs('   ')).toBe(DEFAULT_TURN_STALL_WARN_MS);
        expect(readTurnStallWarnThresholdMs('not-a-number')).toBe(DEFAULT_TURN_STALL_WARN_MS);
        expect(readTurnStallWarnThresholdMs('-1')).toBe(DEFAULT_TURN_STALL_WARN_MS);
    });

    it('honours explicit thresholds and the 0-disables escape hatch', () => {
        expect(readTurnStallWarnThresholdMs('0')).toBe(0);
        expect(readTurnStallWarnThresholdMs('60000')).toBe(60_000);
        expect(readTurnStallWarnThresholdMs(' 900000 ')).toBe(900_000);
        expect(readTurnStallWarnThresholdMs('120000.9')).toBe(120_000);
    });
});

describe('buildTurnStallNoticeSessionEvent', () => {
    it('classifies zero-event silence distinctly from mid-turn provider silence', () => {
        expect(buildTurnStallNoticeSessionEvent({
            stallMs: 900_000,
            lastEventAgeMs: 900_000,
            providerEventCount: 0,
            provider: 'agy',
            turnId: 'session-turn:1',
            providerTurnId: 'provider-turn-1',
        })).toEqual({
            type: 'message',
            message: 'Provider turn has received no provider events for 15m.',
            turnStallNoticeV1: {
                v: 1,
                kind: 'no_provider_events',
                stallMs: 900_000,
                lastEventAgeMs: 900_000,
                providerEventCount: 0,
                provider: 'agy',
                turnId: 'session-turn:1',
                providerTurnId: 'provider-turn-1',
            },
        });

        expect(buildTurnStallNoticeSessionEvent({
            stallMs: 30_000,
            lastEventAgeMs: 30_000,
            providerEventCount: 3,
            provider: 'claude',
            turnId: 'session-turn:2',
        })).toEqual({
            type: 'message',
            message: 'Provider turn has been silent for 30s.',
            turnStallNoticeV1: {
                v: 1,
                kind: 'provider_silent',
                stallMs: 30_000,
                lastEventAgeMs: 30_000,
                providerEventCount: 3,
                provider: 'claude',
                turnId: 'session-turn:2',
            },
        });
    });
});
