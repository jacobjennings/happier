import * as React from 'react';
import type { SavedSecretRevealHistoryV1 } from '@happier-dev/protocol/account/settings/savedSecretResourceActionsV1';

import { ExpandableItem } from '@/components/ui/lists/ExpandableItem';
import { Item } from '@/components/ui/lists/Item';
import { readSavedSecretRevealHistoryInContext } from '@/sync/api/account/apiSavedSecretRevealHistory';
import type { ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import { captureLazyActionAccountContext } from '@/sync/ops/actions/actionAccountContext';
import { t, usePreferredLanguage } from '@/text';
import { formatWithCachedDateTimeFormatter } from '@/utils/datetime/cachedIntlFormatters';

type Props = Readonly<{ scope: ServerAccountScope; secretRef: string; latestHistoryEntryId?: string }>;
type PageRequest = Readonly<{ historyEntryId: string | undefined; cursor?: string }>;

const outcomeTitle = {
    displayed: 'secretsSettings.historyRevealed',
    refused: 'secretsSettings.historyNotShown',
    requested: 'secretsSettings.historyUnconfirmed',
} as const;

export function SavedSecretRevealHistory(props: Props) {
    const [open, setOpen] = React.useState(false);
    return (
        <ExpandableItem expanded={open} onExpandedChange={setOpen}
            header={({ headerProps }) => <Item {...headerProps}
                testID={`saved-secret:${props.secretRef}:history`}
                title={t('secretsSettings.historyTitle')} showChevron={false} />}>
            {open ? <HistoryEntries {...props} /> : null}
        </ExpandableItem>
    );
}

function HistoryEntries({ scope: { serverId, accountId }, secretRef, latestHistoryEntryId }: Props) {
    const language = usePreferredLanguage();
    const [page, setPage] = React.useState<SavedSecretRevealHistoryV1>({ items: [], nextCursor: null });
    const [request, setRequest] = React.useState<PageRequest>({ historyEntryId: latestHistoryEntryId });
    const [status, setStatus] = React.useState<'loading' | 'ready' | 'unavailable'>('loading');

    if (request.historyEntryId !== latestHistoryEntryId) {
        setRequest({ historyEntryId: latestHistoryEntryId });
        setStatus('loading');
    }

    React.useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        const load = async () => {
            try {
                const account = await captureLazyActionAccountContext(serverId, signal);
                try {
                    if (account.accountId !== accountId) {
                        setStatus('unavailable');
                        return;
                    }
                    const result = await readSavedSecretRevealHistoryInContext(account, {
                        ref: secretRef, ...(request.cursor ? { cursor: request.cursor } : {}),
                    }, signal);
                    if (signal.aborted) return;
                    if (result.ok) {
                        setPage(previous => {
                            if (request.cursor) return {
                                items: [...previous.items, ...result.value.items],
                                nextCursor: result.value.nextCursor,
                            };

                            // Join at the server page's last row so the retained cursor
                            // still belongs to a contiguous list. Without overlap, start
                            // paging from the fresh page instead of skipping the gap.
                            const boundary = result.value.items.at(-1);
                            if (result.value.nextCursor === null || !boundary) return result.value;
                            const overlap = previous.items.findIndex(item => item.id === boundary.id);
                            if (overlap === -1) return result.value;
                            return {
                                items: [...result.value.items, ...previous.items.slice(overlap + 1)],
                                nextCursor: previous.nextCursor,
                            };
                        });
                        setStatus('ready');
                    } else setStatus('unavailable');
                } finally {
                    account.dispose();
                }
            } catch {
                if (!signal.aborted) setStatus('unavailable');
            }
        };
        void load();
        return () => controller.abort();
    }, [accountId, request, secretRef, serverId]);

    function loadPage(cursor?: string) {
        setStatus('loading');
        setRequest({ historyEntryId: latestHistoryEntryId, ...(cursor === undefined ? {} : { cursor }) });
    }

    const { nextCursor } = page;
    return <>
        {page.items.map(item => <Item key={item.id} title={t(outcomeTitle[item.outcome])}
            subtitle={formatWithCachedDateTimeFormatter(new Date(item.createdAt), language, { dateStyle: 'medium', timeStyle: 'short' })}
            showChevron={false} />)}
        {status === 'loading' ? <Item title={t('common.loading')} showChevron={false} /> : null}
        {status === 'unavailable' ? <Item title={t('common.retry')} subtitle={t('secretsSettings.historyUnavailable')}
            onPress={() => loadPage(request.cursor)} /> : null}
        {status === 'ready' && page.items.length === 0
            ? <Item title={t('secretsSettings.historyEmpty')} showChevron={false} /> : null}
        {status === 'ready' && nextCursor
            ? <Item title={t('secretsSettings.historyOlder')} onPress={() => loadPage(nextCursor)} /> : null}
    </>;
}
