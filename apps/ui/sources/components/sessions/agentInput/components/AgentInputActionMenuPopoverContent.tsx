import * as React from 'react';
import { View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';

import { Icon } from '@/components/ui/icons/Icon';
import { ActionListSection, type ActionListItem } from '@/components/ui/lists/ActionListSection';
import type { AgentInputActionMenuAction } from '../actionMenuActions';
import { t } from '@/text';

type AgentInputActionMenuPopoverAction = AgentInputActionMenuAction | ActionListItem;

type AgentInputActionMenuPopoverContentProps = Readonly<{
    actionMenuActions: ReadonlyArray<AgentInputActionMenuPopoverAction>;
    /** Present only for an editable composer that is not embedded: the + menu's last row. */
    onCustomizeComposer?: () => void;
}>;

function resolveActionSection(action: AgentInputActionMenuPopoverAction): AgentInputActionMenuAction['section'] {
    return 'section' in action ? action.section : 'controls';
}

export function AgentInputActionMenuPopoverContent(props: AgentInputActionMenuPopoverContentProps) {
    const { theme } = useUnistyles();
    const hasActions = props.actionMenuActions.length > 0;
    const groups = React.useMemo(
        () => props.actionMenuActions.reduce<Array<{ section: AgentInputActionMenuAction['section']; actions: ActionListItem[] }>>((runs, action) => {
            const section = resolveActionSection(action);
            const last = runs[runs.length - 1];
            if (last && last.section === section) last.actions.push(action);
            else runs.push({ section, actions: [action] });
            return runs;
        }, []),
        [props.actionMenuActions],
    );
    const customize = props.onCustomizeComposer;
    const customizeActions = React.useMemo<ReadonlyArray<ActionListItem>>(() => customize ? [{
        id: 'customize-composer',
        testID: 'agent-input-action-menu-customize',
        label: t('navigationPlacement.customizeComposer'),
        icon: <Icon name="sliders-horizontal" size={16} color={theme.colors.composer.chipTint} />,
        onPress: customize,
    }] : [], [customize, theme.colors.composer.chipTint]);

    if (!hasActions && customizeActions.length === 0) {
        return null;
    }

    return (
        <View
            testID="agent-input-action-menu-overlay"
            accessibilityLabel={t('agentInput.actionMenu.title')}
        >
            {groups.map((group, index) => (
                <ActionListSection
                    key={`${group.section}-${index}`}
                    separatorAbove={index > 0}
                    actions={group.actions}
                />
            ))}
            {customizeActions.length > 0 ? (
                <ActionListSection separatorAbove={hasActions} actions={customizeActions} />
            ) : null}
        </View>
    );
}
