import type { ProjectDeploymentDefaultsOutputV1, ProjectDeploymentDefaultsReadInputV1 } from '@happier-dev/protocol/projects/projectDeploymentDefaultsV1';
import { readArtifactForCallerInTx } from '@/app/artifacts/artifactAccessService';
import { readCurrentServerIdentityId } from '@/app/serverIdentity/serverIdentity';
import type { TeamOperationAuthenticationContext } from '@/app/teams/actorContext';
import type { Tx } from '@/storage/inTx';
import { readProjectSourceInTx } from './sources/projectSourceService';

import { readProjectDeploymentDefaultsReferenceInTx } from './projectDeploymentDefaultsReference';

/** Read the defaults leaf pinned to its Source and the existing Artifact reader. */
export async function readProjectDeploymentDefaultsInTx(tx: Tx, actorAccountId: string, input: ProjectDeploymentDefaultsReadInputV1,
    authentication: TeamOperationAuthenticationContext): Promise<ProjectDeploymentDefaultsOutputV1> {
    if (await readCurrentServerIdentityId(process.env, tx) !== input.serverId) return { ok: false, error: 'project_defaults_unavailable' };
    const source = await readProjectSourceInTx(tx, actorAccountId, { serverId: input.serverId, sourceId: input.projectSourceId }, authentication);
    if (!source.ok) return { ok: false, error: 'project_defaults_unavailable' };
    const defaults = await readProjectDeploymentDefaultsReferenceInTx(tx, input.projectSourceId);
    if (!defaults.ok) return { ok: false, error: 'project_defaults_content_unavailable' };
    if (defaults.content) {
        const { contentArtifactId, contentHeaderVersion, contentBodyVersion } = defaults.content;
        const opened = await readArtifactForCallerInTx(tx, { actorAccountId, artifactId: contentArtifactId, projection: 'headers' });
        if (!opened.ok || opened.artifact.kindHint !== 'project-deployment-defaults.v1' || opened.artifact.publicAudience !== 'none'
            || opened.artifact.headerVersion !== contentHeaderVersion || opened.artifact.bodyVersion !== contentBodyVersion) {
            return { ok: false, error: 'project_defaults_content_unavailable' };
        }
    }
    return { ok: true, projectSourceId: input.projectSourceId, sourceRevision: source.source.revision,
        revision: defaults.revision, content: defaults.content };
}
