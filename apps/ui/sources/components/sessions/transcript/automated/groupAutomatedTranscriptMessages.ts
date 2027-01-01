import type { ChatListItem } from '@/components/sessions/chatListItems';
import type { TranscriptTurnUnitListItem } from '../turnGrouping/buildTranscriptTurnUnits';
import type { Message } from '@/sync/domains/messages/messageTypes';
import { readAutomatedMessageSource } from '@/sync/domains/messages/automatedMessage';

type Item = ChatListItem | TranscriptTurnUnitListItem;
type MessageItem = Extract<Item, { kind: 'message' }>;

/**
 * Presentation only. Run oldest-first, after turn decomposition and fork dividers.
 *
 * When `previousItems` is supplied, any automated run that fully contains a previously emitted
 * automated item/group retains the bottom-most contained previous item's identity (`id` and
 * anchor `messageId`), mirroring `applyStickyTurnIdsFromPreviousBuild` so prepend pagination
 * across an automated run preserves renderer item keys and viewport anchors while keeping
 * `automatedMessageIds` in chronological oldest-first order.
 */
export function groupAutomatedTranscriptMessages(
    items: readonly MessageItem[],
    getMessageById: (id: string) => Message | null,
    previousItems?: readonly MessageItem[],
): MessageItem[];
export function groupAutomatedTranscriptMessages(
    items: readonly ChatListItem[],
    getMessageById: (id: string) => Message | null,
    previousItems?: readonly ChatListItem[],
): ChatListItem[];
export function groupAutomatedTranscriptMessages(
    items: readonly TranscriptTurnUnitListItem[],
    getMessageById: (id: string) => Message | null,
    previousItems?: readonly TranscriptTurnUnitListItem[],
): TranscriptTurnUnitListItem[];
export function groupAutomatedTranscriptMessages(
    items: readonly Item[],
    getMessageById: (id: string) => Message | null,
    previousItems?: readonly Item[],
): Item[] {
    const previousMessageItems: MessageItem[] = [];
    const previousIndexByMemberId = new Map<string, number>();
    const previousMemberCounts: number[] = [];
    if (previousItems && previousItems.length > 0) {
        for (const previousItem of previousItems) {
            if (previousItem.kind !== 'message') continue;
            const previousIndex = previousMessageItems.length;
            previousMessageItems.push(previousItem);
            const prevMembers = previousItem.automatedMessageIds ?? [previousItem.messageId];
            previousMemberCounts.push(prevMembers.length);
            for (const memberId of prevMembers) {
                previousIndexByMemberId.set(memberId, previousIndex);
            }
        }
    }

    const output: Item[] = [];
    let anchor: MessageItem | null = null;
    let runItems: MessageItem[] = [];
    let members: string[] = [];
    const flush = () => {
        if (anchor) {
            let resolvedAnchor = anchor;
            if (previousMessageItems.length > 0 && members.length > 1) {
                const containedCountByPreviousIndex = new Map<number, number>();
                for (const memberId of members) {
                    const previousIndex = previousIndexByMemberId.get(memberId);
                    if (previousIndex == null) continue;
                    containedCountByPreviousIndex.set(
                        previousIndex,
                        (containedCountByPreviousIndex.get(previousIndex) ?? 0) + 1,
                    );
                }
                let stickyPreviousIndex: number | null = null;
                for (const [previousIndex, containedCount] of containedCountByPreviousIndex) {
                    if (containedCount !== previousMemberCounts[previousIndex]) continue;
                    if (stickyPreviousIndex == null || previousIndex > stickyPreviousIndex) {
                        stickyPreviousIndex = previousIndex;
                    }
                }
                if (stickyPreviousIndex != null) {
                    const stickyPrevious = previousMessageItems[stickyPreviousIndex]!;
                    const matchingRunItem = runItems.find((item) => item.messageId === stickyPrevious.messageId);
                    resolvedAnchor = matchingRunItem
                        ? { ...matchingRunItem, id: stickyPrevious.id }
                        : { ...anchor, id: stickyPrevious.id, messageId: stickyPrevious.messageId };
                }
            }
            output.push(members.length > 1 ? { ...resolvedAnchor, automatedMessageIds: members } : resolvedAnchor);
        }
        anchor = null;
        runItems = [];
        members = [];
    };
    for (const item of items) {
        const message = item.kind === 'message' ? getMessageById(item.messageId) : null;
        if (item.kind !== 'message' || message?.kind !== 'user-text' || !readAutomatedMessageSource(message.meta)) {
            flush();
            output.push(item);
            continue;
        }
        if (anchor && (anchor.originSessionId !== item.originSessionId || anchor.isReadOnlyContext !== item.isReadOnlyContext)) flush();
        anchor ??= item;
        runItems.push(item);
        for (const id of item.automatedMessageIds ?? [item.messageId]) members.push(id);
    }
    flush();
    return output;
}
