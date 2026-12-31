import { DeploymentArtifactContentReferenceV1Schema } from '@happier-dev/protocol/deployments/deploymentActionsV1';
import type { Tx } from '@/storage/inTx';

export async function readProjectDeploymentDefaultsReferenceInTx(tx: Tx, sourceId: string) {
    const row = await tx.projectDeploymentDefaults.findUnique({ where: { projectSourceId: sourceId } });
    if (!row) return { ok: true, revision: 0, content: null } as const;
    if (row.contentArtifactId === null && row.contentHeaderVersion === null && row.contentBodyVersion === null) {
        return { ok: true, revision: row.revision, content: null } as const;
    }
    const reference = DeploymentArtifactContentReferenceV1Schema.safeParse({
        contentArtifactId: row.contentArtifactId,
        contentHeaderVersion: row.contentHeaderVersion,
        contentBodyVersion: row.contentBodyVersion,
    });
    return reference.success ? { ok: true, revision: row.revision, content: reference.data } as const : { ok: false } as const;
}
