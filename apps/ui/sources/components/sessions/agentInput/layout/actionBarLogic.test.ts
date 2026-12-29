import { describe, expect, it } from 'vitest';
import {
    getHasAnyAgentInputActions,
    resolveAgentInputActionBarLayout,
    shouldShowSecondaryControlRow,
} from './actionBarLogic';

describe('agentInput/actionBarLogic', () => {
    it('resolves configured action-bar layouts through one physical-flow owner', () => {
        expect(resolveAgentInputActionBarLayout('auto')).toBe('wrap');
        expect(resolveAgentInputActionBarLayout('wrap')).toBe('wrap');
        expect(resolveAgentInputActionBarLayout('scroll')).toBe('scroll');
        expect(resolveAgentInputActionBarLayout(undefined)).toBe('wrap');
        expect(resolveAgentInputActionBarLayout(null)).toBe('wrap');
    });

    it('shows the secondary controls row in wrap and scroll modes when controls exist', () => {
        expect(shouldShowSecondaryControlRow('wrap', true)).toBe(true);
        expect(shouldShowSecondaryControlRow('wrap', false)).toBe(false);
        expect(shouldShowSecondaryControlRow('scroll', true)).toBe(true);
        expect(shouldShowSecondaryControlRow('scroll', false)).toBe(false);
    });

    it('treats resume as an action (prevents collapsed menu from being empty)', () => {
        expect(getHasAnyAgentInputActions({
            showPermissionChip: false,
            hasProfile: false,
            hasEnvVars: false,
            hasAgent: false,
            hasRecipient: false,
            hasDelivery: false,
            hasExtraActionChips: false,
            hasMachine: false,
            hasPath: false,
            hasResume: true,
            hasFiles: false,
            hasStop: false,
        })).toBe(true);
    });

    it('returns false when there are no actions', () => {
        expect(getHasAnyAgentInputActions({
            showPermissionChip: false,
            hasProfile: false,
            hasEnvVars: false,
            hasAgent: false,
            hasRecipient: false,
            hasDelivery: false,
            hasExtraActionChips: false,
            hasMachine: false,
            hasPath: false,
            hasResume: false,
            hasFiles: false,
            hasStop: false,
        })).toBe(false);
    });

    it('treats delivery as an action so collapsed controls stay reachable', () => {
        expect(getHasAnyAgentInputActions({
            showPermissionChip: false,
            hasProfile: false,
            hasEnvVars: false,
            hasAgent: false,
            hasRecipient: false,
            hasDelivery: true,
            hasExtraActionChips: false,
            hasMachine: false,
            hasPath: false,
            hasResume: false,
            hasFiles: false,
            hasStop: false,
        })).toBe(true);
    });

    it('treats canonical extra action chips as actions so collapsed controls stay reachable', () => {
        expect(getHasAnyAgentInputActions({
            showPermissionChip: false,
            hasProfile: false,
            hasEnvVars: false,
            hasAgent: false,
            hasRecipient: false,
            hasDelivery: false,
            hasExtraActionChips: true,
            hasMachine: false,
            hasPath: false,
            hasResume: false,
            hasFiles: false,
            hasStop: false,
        })).toBe(true);
    });
});
