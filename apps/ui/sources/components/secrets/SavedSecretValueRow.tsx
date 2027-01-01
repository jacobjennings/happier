import * as React from 'react';
import { AppState } from 'react-native';
import type { SavedSecretCatalogEntryV1 } from '@happier-dev/protocol/account/settings/savedSecretCatalogV1';
import { approvalArtifactBodyMatchesHeaderV1 } from '@happier-dev/protocol/approvals/approvalArtifactHeaderV1';
import type { ApprovalRequest } from '@happier-dev/protocol/approvals/approvalRequestV1';

import { useIsFocused } from '@/components/appShell/workspace/destinationRoute';
import { ApprovalDecisionBar } from '@/components/approvals/ApprovalDecisionBar';
import { useInlineApprovalDecision } from '@/components/approvals/ApprovalInlineDecision';
import { useMountedActionExecution } from '@/components/approvals/useMountedActionExecution';
import { RoundButton } from '@/components/ui/buttons/RoundButton';
import { Item } from '@/components/ui/lists/Item';
import { Modal } from '@/modal';
import type { DecryptedArtifact } from '@/sync/domains/artifacts/artifactTypes';
import type { ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import { captureLazyActionAccountContext } from '@/sync/ops/actions/actionAccountContext';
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

function RevealApproval(props: Readonly<{
    artifact: DecryptedArtifact;
    request: ApprovalRequest;
    serverId: string;
    testID: string;
    onDismiss: () => void;
}>) {
    const { artifact, request, serverId, testID, onDismiss } = props;
    const decision = useInlineApprovalDecision(artifact, request, '', serverId);
    return <ApprovalDecisionBar size="small" layout="inline" disabled={decision.deciding !== null}
        approve={{ label: t('secretsSettings.revealConfirm'), testID: `${testID}:approve`,
            disabled: !decision.decidesHere, busy: decision.deciding === 'approve', onPress: () => { void decision.answer('approve'); } }}
        reject={{ testID: `${testID}:reject`, busy: decision.deciding === 'reject', onPress: () => { void decision.answer('reject'); } }}
        dismiss={{ testID: `${testID}:dismiss`, onPress: onDismiss }} />;
}

/** This exact mounted row owns the displayed value and the lifetime of its private read. */
function MountedDisclosure(props: DisclosureProps & Readonly<{ revision: number }>) {
    const { entry, scope, revision } = props;
    const [state, setState] = React.useState<DisclosureState>({ status: 'hidden' });
    const { execute, approval, ready } = useMountedActionExecution(scope);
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
        if (invocation.current || !ready || !isForeground()) return;
        const current: RevealInvocation = { controller: new AbortController() };
        invocation.current = current;
        const { signal } = current.controller;
        const isCurrent = () => invocation.current === current && !signal.aborted && isForeground();
        setState({ status: 'pending' });
        try {
            const confirmed = await Modal.confirm(
                t('secretsSettings.revealConfirmTitle', { name: entry.name ?? t('secrets.catalog.unavailableName') }),
                t('secretsSettings.revealConfirmBody'),
                { confirmText: t('secretsSettings.revealConfirm'), cancelText: t('common.cancel'), signal },
            );
            if (!isCurrent()) return;
            if (!confirmed) { hide(); return; }

            const actionId = 'secrets.shared.reveal';
            const result = await execute(actionId, { ref: entry.ref, expectedRevision: revision }, {
                signal, presentUserConfirmation: { actionId },
                executorOptions: {
                    // This private port makes the mounted Action owner retain this exact invocation across Ask First.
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
                },
            });
            if (result.ok && current.dispose) return;
            if (!result.ok && (result.errorCode === 'approval_rejected' || result.errorCode === 'approval_canceled') && isCurrent()) {
                hide();
                return;
            }
        } catch {
            // Transport and custody errors use one value-free UI failure.
        }
        if (isCurrent()) {
            release();
            setState({ status: 'refused' });
        }
    }

    const displayed = state.status === 'displayed';
    const artifact = state.status === 'pending' ? approval.artifact : null;
    const pending = artifact?.id === approval.approvalId && typeof artifact?.body === 'string'
        ? approvalArtifactBodyMatchesHeaderV1(artifact.header ?? {}, artifact.body) : null;
    const testID = `saved-secret:${entry.ref}`;
    const disclosureAction = artifact && pending?.family === 'built_in' && pending.request.status === 'open'
        ? <RevealApproval artifact={artifact} request={pending.request} serverId={scope.serverId}
            testID={`${testID}:approval`} onDismiss={hide} />
        : <RoundButton testID={`${testID}:${displayed ? 'hide' : 'reveal'}`}
            size="small" display="secondary"
            title={t(displayed ? 'secretsSettings.hideValue' : 'secretsSettings.revealValue')}
            loading={state.status === 'pending'} disabled={!displayed && (!ready || state.status === 'pending')}
            onPress={displayed ? hide : () => { void reveal(); }} />;
    return <>
        <SavedSecretValueRow {...props} value={displayed ? state.value : undefined} refused={state.status === 'refused'}
            disclosureAction={props.canReveal ? disclosureAction : undefined} />
        <SavedSecretRevealHistory scope={scope} secretRef={entry.ref} latestHistoryEntryId={historyEntryId} />
    </>;
}
