import * as React from 'react';
import type { TranscriptRowLayoutMutation } from '@/components/sessions/transcript/measurement/TranscriptRowLayoutMutationContext';

export type AutomatedMessageExpansionController = Readonly<{
    expandedAutomatedMessageIds: ReadonlySet<string>;
    expandedAutomatedGroupMemberIds: ReadonlySet<string>;
    resolveAutomatedMessageExpanded: (messageId: string) => boolean;
    resolveAutomatedGroupExpanded: (memberIds: readonly string[]) => boolean;
    setAutomatedMessageExpanded: (
        messageId: string,
        expanded: boolean,
        options?: Readonly<{ insideGroup?: boolean }>,
    ) => void;
    setAutomatedGroupExpanded: (request: Readonly<{
        groupId: string;
        memberIds: readonly string[];
        expanded: boolean;
    }>) => void;
}>;

const EMPTY_STRING_SET: ReadonlySet<string> = new Set<string>();

const AutomatedMessageExpansionContext = React.createContext<AutomatedMessageExpansionController | null>(null);

export const AutomatedMessageExpansionProvider = AutomatedMessageExpansionContext.Provider;

export function useOptionalAutomatedMessageExpansion(): AutomatedMessageExpansionController | null {
    return React.useContext(AutomatedMessageExpansionContext);
}

export function useAutomatedMessageExpansionState(params: Readonly<{
    prepareExpansionStateChange: (mutation: TranscriptRowLayoutMutation) => void;
    resetKey?: string;
}>): AutomatedMessageExpansionController {
    const { prepareExpansionStateChange, resetKey } = params;
    const [state, setState] = React.useState<Readonly<{
        resetKey: string | undefined;
        expandedMessageIds: ReadonlySet<string>;
        expandedGroupMemberIds: ReadonlySet<string>;
    }>>(() => ({
        resetKey,
        expandedMessageIds: EMPTY_STRING_SET,
        expandedGroupMemberIds: EMPTY_STRING_SET,
    }));

    const expandedAutomatedMessageIds = state.resetKey === resetKey
        ? state.expandedMessageIds
        : EMPTY_STRING_SET;
    const expandedAutomatedGroupMemberIds = state.resetKey === resetKey
        ? state.expandedGroupMemberIds
        : EMPTY_STRING_SET;

    const resolveAutomatedMessageExpanded = React.useCallback((messageId: string): boolean => {
        return expandedAutomatedMessageIds.has(messageId);
    }, [expandedAutomatedMessageIds]);

    const resolveAutomatedGroupExpanded = React.useCallback((memberIds: readonly string[]): boolean => {
        return memberIds.some((id) => expandedAutomatedGroupMemberIds.has(id));
    }, [expandedAutomatedGroupMemberIds]);

    const setAutomatedMessageExpanded = React.useCallback((
        messageId: string,
        expanded: boolean,
        options?: Readonly<{ insideGroup?: boolean }>,
    ) => {
        if (resolveAutomatedMessageExpanded(messageId) === expanded) return;
        prepareExpansionStateChange({
            reason: expanded ? 'expand' : 'collapse',
            sourceId: messageId,
        });
        setState((prev) => {
            const prevMessages = prev.resetKey === resetKey ? prev.expandedMessageIds : EMPTY_STRING_SET;
            const prevGroupMembers = prev.resetKey === resetKey ? prev.expandedGroupMemberIds : EMPTY_STRING_SET;
            const nextMessages = new Set(prevMessages);
            const nextGroupMembers = new Set(prevGroupMembers);
            if (expanded) {
                nextMessages.add(messageId);
                // Keep a standalone expanded message open if subsequent messages append/prepend
                // and merge it into a counted automated group.
                nextGroupMembers.add(messageId);
            } else {
                nextMessages.delete(messageId);
                if (options?.insideGroup !== true) {
                    nextGroupMembers.delete(messageId);
                }
            }
            return {
                resetKey,
                expandedMessageIds: nextMessages,
                expandedGroupMemberIds: nextGroupMembers,
            };
        });
    }, [prepareExpansionStateChange, resetKey, resolveAutomatedMessageExpanded]);

    const setAutomatedGroupExpanded = React.useCallback((request: Readonly<{
        groupId: string;
        memberIds: readonly string[];
        expanded: boolean;
    }>) => {
        if (resolveAutomatedGroupExpanded(request.memberIds) === request.expanded) return;
        prepareExpansionStateChange({
            reason: request.expanded ? 'expand' : 'collapse',
            sourceId: request.groupId,
        });
        setState((prev) => {
            const prevMessages = prev.resetKey === resetKey ? prev.expandedMessageIds : EMPTY_STRING_SET;
            const prevGroupMembers = prev.resetKey === resetKey ? prev.expandedGroupMemberIds : EMPTY_STRING_SET;
            const nextMessages = new Set(prevMessages);
            const nextGroupMembers = new Set(prevGroupMembers);
            if (request.expanded) {
                for (const id of request.memberIds) {
                    nextGroupMembers.add(id);
                }
            } else {
                for (const id of request.memberIds) {
                    nextGroupMembers.delete(id);
                    nextMessages.delete(id);
                }
            }
            return {
                resetKey,
                expandedMessageIds: nextMessages,
                expandedGroupMemberIds: nextGroupMembers,
            };
        });
    }, [prepareExpansionStateChange, resetKey, resolveAutomatedGroupExpanded]);

    return React.useMemo(() => ({
        expandedAutomatedMessageIds,
        expandedAutomatedGroupMemberIds,
        resolveAutomatedMessageExpanded,
        resolveAutomatedGroupExpanded,
        setAutomatedMessageExpanded,
        setAutomatedGroupExpanded,
    }), [
        expandedAutomatedGroupMemberIds,
        expandedAutomatedMessageIds,
        resolveAutomatedGroupExpanded,
        resolveAutomatedMessageExpanded,
        setAutomatedGroupExpanded,
        setAutomatedMessageExpanded,
    ]);
}
