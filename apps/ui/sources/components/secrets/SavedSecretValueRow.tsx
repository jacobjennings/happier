import * as React from 'react';
import { AppState } from 'react-native';
import type { SavedSecretCatalogEntryV1 } from '@happier-dev/protocol/account/settings/savedSecretCatalogV1';

import { useIsFocused } from '@/components/appShell/workspace/destinationRoute';
import { RoundButton } from '@/components/ui/buttons/RoundButton';
import { Item } from '@/components/ui/lists/Item';
import { Modal } from '@/modal';
import type { ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import { captureLazyActionAccountContext } from '@/sync/ops/actions/actionAccountContext';
import { createFrontDoorActionExecute } from '@/sync/ops/actions/frontDoorRuntimeActionExecutor';
import { openSavedSecretReveal } from '@/sync/ops/settings/openSavedSecretReveal';
import { t } from '@/text';
import { SavedSecretRevealHistory } from './SavedSecretRevealHistory';

type ValueRowProps = Readonly<{ replaceTestID: string; onReplace?: () => void; disabled?: boolean }>;

export function SavedSecretValueRow(props: ValueRowProps & Readonly<{
    value?: string;
    refused?: boolean;
    disclosureAction?: React.ReactNode;
}>) {
    const replace = props.onReplace ? (
        <RoundButton testID={props.replaceTestID} size="small" display="secondary"
            title={t('secrets.actions.replace')} disabled={props.disabled} onPress={props.onReplace} />
    ) : undefined;
    return (
        <Item
            title={t('secretsSettings.valueTitle')}
            subtitle={props.value ?? t(props.refused ? 'secretsSettings.valueRefused' : 'secretsSettings.valueSaved')}
            subtitleLines={0}
            subtitleAccessory={props.disclosureAction}
            showChevron={false}
            showDivider={false}
            rightElement={replace}
        />
    );
}

type DisclosureProps = ValueRowProps & Readonly<{
    scope: ServerAccountScope;
    entry: SavedSecretCatalogEntryV1;
    canReveal: boolean;
}>;

export function SharedSavedSecretValueRow(props: DisclosureProps) {
    const focused = useIsFocused();
    const { entry } = props;
    if (!focused || entry.revision === null) return <SavedSecretValueRow {...props} />;
    return <MountedDisclosure key={JSON.stringify([props.scope.serverId, props.scope.accountId, entry.ref, entry.revision, entry.encryptionMode, props.canReveal])}
        {...props} revision={entry.revision} />;
}

type DisclosureState =
    | { status: 'hidden' | 'pending' | 'refused' }
    | { status: 'displayed'; value: string };
type RevealInvocation = { controller: AbortController; dispose?: () => void };

function isForeground() {
    return AppState.currentState !== 'background' && AppState.currentState !== 'inactive'
        && (typeof document === 'undefined' || document.visibilityState !== 'hidden');
}

/** This exact mounted row owns the displayed value and the lifetime of its private read. */
function MountedDisclosure(props: DisclosureProps & Readonly<{ revision: number }>) {
    const { entry, scope, revision } = props;
    const [state, setState] = React.useState<DisclosureState>({ status: 'hidden' });
    const [historyEntryId, setHistoryEntryId] = React.useState<string>();
    const invocation = React.useRef<RevealInvocation | null>(null);
    const release = React.useCallback(() => {
        const current = invocation.current;
        invocation.current = null;
        current?.dispose?.();
        current?.controller.abort();
    }, []);
    const hide = React.useCallback(() => {
        release();
        setState(previous => previous.status === 'hidden' ? previous : { status: 'hidden' });
    }, [release]);
    React.useLayoutEffect(() => {
        const native = AppState.addEventListener('change', next => {
            if (next === 'inactive' || next === 'background') hide();
        });
        const onVisibilityChange = () => { if (!isForeground()) hide(); };
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityChange);
        return () => {
            release();
            native.remove();
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange);
        };
    }, [hide, release]);

    async function reveal() {
        if (invocation.current || !isForeground()) return;
        const current: RevealInvocation = { controller: new AbortController() };
        invocation.current = current;
        const { signal } = current.controller;
        const isCurrent = () => invocation.current === current && !signal.aborted && isForeground();
        setState({ status: 'pending' });
        try {
            const confirmed = await Modal.confirm(
                t('secretsSettings.revealConfirmTitle', { name: entry.name ?? t('secrets.catalog.unavailableName') }),
                t('secretsSettings.revealConfirmBody'),
                { confirmText: t('secretsSettings.revealConfirm'), cancelText: t('common.cancel') },
            );
            if (!isCurrent()) return;
            if (!confirmed) { hide(); return; }

            const actionId = 'secrets.shared.reveal';
            const execute = createFrontDoorActionExecute(undefined, {
                savedSecretRevealAction: async ({ input }) => {
                    const unavailable = { ok: false, errorCode: 'content_unavailable', error: 'content_unavailable' } as const;
                    if (!isCurrent() || input.ref !== entry.ref || input.expectedRevision !== revision) return unavailable;
                    const account = await captureLazyActionAccountContext(scope.serverId, signal);
                    let retained = false;
                    try {
                        if (!isCurrent() || account.accountId !== scope.accountId) return unavailable;
                        const material = await openSavedSecretReveal(account, input, signal, isCurrent);
                        if (!material || !isCurrent() || !account.accountLifetime.isCurrent()) return unavailable;
                        setHistoryEntryId(material.historyEntryId);
                        if (!('value' in material)) return unavailable;
                        const retirement = account.accountLifetime.onRetire(hide);
                        current.dispose = () => {
                            retirement.dispose();
                            account.dispose();
                        };
                        retained = true;
                        setState({ status: 'displayed', value: material.value });
                        return {
                            status: 'displayed',
                            ...(material.historyEntryId ? { historyEntryId: material.historyEntryId } : {}),
                        };
                    } finally {
                        if (!retained) account.dispose();
                    }
                },
            });
            const result = await execute(actionId, { ref: entry.ref, expectedRevision: revision }, {
                surface: 'ui', authority: 'present_user', actionCaller: { kind: 'host' },
                expectedAccountId: scope.accountId, serverId: scope.serverId, signal,
                presentUserConfirmation: { actionId },
            });
            if (result.ok && current.dispose) return;
        } catch {
            // Transport and custody errors use one value-free UI failure.
        }
        if (isCurrent()) {
            release();
            setState({ status: 'refused' });
        }
    }

    const displayed = state.status === 'displayed';
    return <>
        <SavedSecretValueRow {...props} value={displayed ? state.value : undefined} refused={state.status === 'refused'}
        disclosureAction={props.canReveal ? <RoundButton testID={`saved-secret:${entry.ref}:${displayed ? 'hide' : 'reveal'}`}
            size="small" display="secondary"
            title={t(displayed ? 'secretsSettings.hideValue' : 'secretsSettings.revealValue')}
            loading={state.status === 'pending'} disabled={state.status === 'pending'}
            onPress={displayed ? hide : () => { void reveal(); }} /> : undefined} />
        <SavedSecretRevealHistory scope={scope} secretRef={entry.ref} latestHistoryEntryId={historyEntryId} />
    </>;
}
