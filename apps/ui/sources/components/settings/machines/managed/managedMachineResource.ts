import type { ManagedMachineV1 } from '@happier-dev/protocol/machines/managed/managedMachineV1';
import type { ActionOperationSnapshotV1 } from '@happier-dev/protocol/actions/operations/v1';
import { sameStrictJsonValue } from '@happier-dev/protocol/json/strictJsonValue';

export function managedMachineOperationMatchesResource(machine: ManagedMachineV1, snapshot: ActionOperationSnapshotV1): boolean {
    const reference = snapshot.domainRef;
    if (snapshot.scope.machineId !== machine.controller.machineId || reference?.kind !== 'managedMachine' || reference.id !== machine.id) return false;
    if (reference.resource || reference.controller) {
        return Boolean(reference.resource && reference.controller && sameStrictJsonValue(reference.resource, machine.resource)
            && sameStrictJsonValue(reference.controller, machine.controller));
    }
    return machine.allocation === 'unsubmitted' || machine.allocation === 'may-exist';
}

/** Provider/allocation evidence of removal, independent of enrollment history or list membership. */
export function isManagedMachineResourceAbsent(machine: Pick<ManagedMachineV1, 'allocation' | 'observation'>): boolean {
    return machine.allocation === 'confirmed-absent' || machine.observation?.availability === 'absent';
}
