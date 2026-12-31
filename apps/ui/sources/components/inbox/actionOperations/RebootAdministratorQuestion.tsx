import * as React from 'react';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import type { MachineSudoPasswordPromptV1 } from '@happier-dev/protocol';

import { RoundButton } from '@/components/ui/buttons/RoundButton';
import { FieldTextInput } from '@/components/ui/forms/FieldTextInput';
import { Text } from '@/components/ui/text/Text';
import { createFrontDoorActionExecute } from '@/sync/ops/actions/frontDoorRuntimeActionExecutor';
import { t } from '@/text';

const execute = createFrontDoorActionExecute();

export function RebootAdministratorQuestion(props: Readonly<{
    serverId: string;
    accountId: string;
    machineId: string;
    installationId: string;
    operationId: string;
    task: Readonly<{ id: string; prompt: MachineSudoPasswordPromptV1 }>;
}>) {
    const [password, setPassword] = React.useState('');
    const [pending, setPending] = React.useState(false);
    const [failed, setFailed] = React.useState(false);
    const submission = React.useRef<AbortController | null>(null);
    React.useEffect(() => () => submission.current?.abort(), []);

    const label = t('inbox.actionOperations.rebootAttendance.password', { username: props.task.prompt.adminUsername });
    const submit = async () => {
        if (!password || submission.current) return;
        const controller = new AbortController();
        submission.current = controller;
        setPassword('');
        setPending(true);
        setFailed(false);
        try {
            const result = await execute('action.operations.task.respond', {
                serverId: props.serverId, machineId: props.machineId, installationId: props.installationId,
                operationId: props.operationId, taskId: props.task.id, prompt: props.task.prompt,
                answer: { password },
            }, { surface: 'ui', authority: 'present_user', serverId: props.serverId,
                expectedAccountId: props.accountId, signal: controller.signal });
            if (result.ok) return; // The operation's next snapshot removes the answered question.
        } catch {
            // The transport or Account lifetime can retire while sending.
        }
        if (!controller.signal.aborted) {
            submission.current = null;
            setPending(false);
            setFailed(true);
        }
    };
    return (
        <View style={styles.question}>
            <Text variant="body">{label}</Text>
            <FieldTextInput
                accessibilityLabel={label}
                testID="reboot-administrator-password"
                value={password}
                onChangeText={setPassword}
                secureTextEntry
                autoComplete="off"
                textContentType="none"
                autoCapitalize="none"
                editable={!pending}
                onSubmitEditing={submit}
                error={failed ? t('inbox.actionOperations.rebootAttendance.failed') : null}
            />
            <RoundButton testID="reboot-administrator-submit" title={t('inbox.actionOperations.rebootAttendance.submit')}
                disabled={!password || pending} loading={pending} onPress={submit} />
        </View>
    );
}

const styles = StyleSheet.create(theme => ({
    question: { gap: theme.space.s8 },
}));
