import { describe, expect, it } from 'vitest';
import type { ChatListItem } from '@/components/sessions/chatListItems';
import type { Message } from '@/sync/domains/messages/messageTypes';
import {
    buildTranscriptRowShellSignature,
    resolveTranscriptRowItemType,
} from '../measurement/transcriptRowShellSignature';
import { resolveCommittedUtteranceIdentityForEstimate } from '../measurement/estimateTranscriptRowHeightFromCache';
import { groupAutomatedTranscriptMessages } from './groupAutomatedTranscriptMessages';

function automatedMessage(id: string, seq: number, text = `Automated ${id}`, source = 'harness'): Message {
    return {
        kind: 'user-text',
        id,
        localId: `local-${id}`,
        createdAt: seq * 1000,
        seq,
        text,
        meta: { automatedSource: source },
    };
}

function ownerMessage(id: string, seq: number, text = `Owner ${id}`): Message {
    return {
        kind: 'user-text',
        id,
        localId: `local-${id}`,
        createdAt: seq * 1000,
        seq,
        text,
    };
}

function messageRow(message: Message): Extract<ChatListItem, { kind: 'message' }> {
    return {
        kind: 'message',
        id: `msg:${message.id}`,
        messageId: message.id,
        createdAt: message.createdAt,
        seq: message.seq ?? null,
    };
}

describe('groupAutomatedTranscriptMessages', () => {
    it('preserves bottom-most previous group identity when older automated messages prepend across a group', () => {
        const m8 = automatedMessage('m8', 8);
        const m9 = automatedMessage('m9', 9);
        const m10 = automatedMessage('m10', 10);
        const m11 = automatedMessage('m11', 11);
        const owner = ownerMessage('u12', 12);
        const byId = new Map<string, Message>([m8, m9, m10, m11, owner].map((m) => [m.id, m]));
        const getMessageById = (id: string) => byId.get(id) ?? null;

        const initial = groupAutomatedTranscriptMessages(
            [messageRow(m10), messageRow(m11), messageRow(owner)],
            getMessageById,
        );
        expect(initial).toHaveLength(2);
        expect(initial[0]).toMatchObject({
            kind: 'message',
            id: 'msg:m10',
            messageId: 'm10',
            automatedMessageIds: ['m10', 'm11'],
        });

        const afterPrepend = groupAutomatedTranscriptMessages(
            [messageRow(m8), messageRow(m9), messageRow(m10), messageRow(m11), messageRow(owner)],
            getMessageById,
            initial,
        );
        expect(afterPrepend).toHaveLength(2);
        expect(afterPrepend[0]).toMatchObject({
            kind: 'message',
            id: 'msg:m10',
            messageId: 'm10',
            automatedMessageIds: ['m8', 'm9', 'm10', 'm11'],
        });
    });

    it('keeps unified recycle type and constant collapsed signature from standalone through append and prepend', () => {
        const m9 = automatedMessage('m9', 9);
        const m10 = automatedMessage('m10', 10);
        const m11 = automatedMessage('m11', 11);
        const byId = new Map<string, Message>([m9, m10, m11].map((m) => [m.id, m]));
        const getMessageById = (id: string) => byId.get(id) ?? null;

        const standalone = groupAutomatedTranscriptMessages([messageRow(m10)], getMessageById);
        const appended = groupAutomatedTranscriptMessages([messageRow(m10), messageRow(m11)], getMessageById, standalone);
        const prepended = groupAutomatedTranscriptMessages([messageRow(m9), messageRow(m10), messageRow(m11)], getMessageById, appended);

        for (const row of [standalone[0]!, appended[0]!, prepended[0]!]) {
            expect(resolveTranscriptRowItemType({
                activeThinkingMessageId: null,
                getMessageById,
                item: row,
            })).toBe('message:automated');
            expect(resolveCommittedUtteranceIdentityForEstimate(row, getMessageById)).toBeNull();
        }

        const buildSig = (
            item: ChatListItem,
            groupExpanded = false,
            expandedIds: ReadonlySet<string> = new Set(),
        ) => buildTranscriptRowShellSignature({
            activeThinkingMessageId: null,
            expandedToolCallsAnchorMessageIds: new Set(),
            forkMessageMetadataById: null,
            getMessageById,
            getMessageRevisionById: () => 1,
            groupingMode: 'turns',
            item,
            latestCommittedActivityKey: null,
            resolveActionDraftFieldOptions: () => [],
            resolveAutomatedGroupExpanded: () => groupExpanded,
            resolveAutomatedMessageExpanded: (id) => expandedIds.has(id),
            resolveThinkingExpanded: () => false,
            sessionActive: false,
            widthBucket: 'w400',
            fontScaleKey: 'f1',
        });

        const sigStandalone = buildSig(standalone[0]!);
        const sigAppended = buildSig(appended[0]!);
        const sigPrepended = buildSig(prepended[0]!);

        expect(sigAppended.itemId).toBe(sigStandalone.itemId);
        expect(sigPrepended.itemId).toBe(sigStandalone.itemId);
        expect(sigAppended.kind).toBe('message:automated');
        expect(sigAppended.structuralKey).toBe(sigStandalone.structuralKey);
        expect(sigAppended.expansionKey).toBe(sigStandalone.expansionKey);
        expect(sigPrepended.structuralKey).toBe(sigStandalone.structuralKey);
        expect(sigPrepended.expansionKey).toBe(sigStandalone.expansionKey);

        const sigGroupExpanded = buildSig(prepended[0]!, true, new Set());
        const sigMemberExpanded = buildSig(prepended[0]!, true, new Set(['m10']));
        expect(sigGroupExpanded.expansionKey).not.toBe(sigPrepended.expansionKey);
        expect(sigMemberExpanded.expansionKey).not.toBe(sigGroupExpanded.expansionKey);
    });
});
