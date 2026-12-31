-- Rebuild to make Account attribution nullable while retaining all resource constraints.
PRAGMA foreign_keys=OFF;

CREATE TABLE "new_ProjectSource" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdByAccountId" TEXT,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "name" TEXT NOT NULL,
    "repository" JSONB NOT NULL,
    "defaultRef" TEXT,
    "subdir" TEXT,
    "audience" JSONB NOT NULL,
    "attachments" JSONB NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "ownerAccountId" TEXT,
    "ownerTeamId" TEXT,
    CONSTRAINT "ProjectSource_createdByAccountId_fkey" FOREIGN KEY ("createdByAccountId") REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ProjectSource_ownerAccountId_fkey" FOREIGN KEY ("ownerAccountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_ProjectSource" (
    "id", "createdByAccountId", "revision", "name", "repository", "defaultRef", "subdir", "audience", "attachments", "createdAt", "updatedAt", "ownerAccountId", "ownerTeamId"
)
SELECT
    "id",
    "createdByAccountId",
    "revision",
    "name",
    "repository",
    "defaultRef",
    "subdir",
    "audience",
    "attachments",
    "createdAt",
    "updatedAt",
    CASE
        WHEN "owner" IS NULL OR json_type("owner") = 'null' THEN "createdByAccountId"
        WHEN json_extract("owner", '$.kind') = 'account' AND json_type("owner", '$.accountId') = 'text'
            AND (SELECT count(*) FROM json_each("owner")) = 2 THEN json_extract("owner", '$.accountId')
    END,
    CASE
        WHEN json_extract("owner", '$.kind') = 'team' AND json_type("owner", '$.teamId') = 'text'
            AND (SELECT count(*) FROM json_each("owner")) = 2 THEN json_extract("owner", '$.teamId')
    END
FROM "ProjectSource";
DROP TABLE "ProjectSource";
ALTER TABLE "new_ProjectSource" RENAME TO "ProjectSource";
CREATE INDEX "ProjectSource_createdByAccountId_id_idx" ON "ProjectSource"("createdByAccountId", "id");
CREATE INDEX "ProjectSource_ownerAccountId_id_idx" ON "ProjectSource"("ownerAccountId", "id");

CREATE TABLE "new_DeploymentEnvironment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "projectSourceId" TEXT NOT NULL,
    "createdByAccountId" TEXT,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "protection" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "deployerMode" TEXT NOT NULL,
    "controllerMachineId" TEXT NOT NULL,
    "buildMachineId" TEXT,
    "runtimeTargetLinkId" TEXT,
    "contentArtifactId" TEXT NOT NULL,
    "contentHeaderVersion" INTEGER NOT NULL,
    "contentBodyVersion" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "deletedAt" DATETIME,
    "edgeMachineId" TEXT REFERENCES "Machine"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "pendingDeployContent" JSONB,
    "referencedSavedSecretRevisions" JSONB,
    "previewTemplateEnvironmentId" TEXT
    CONSTRAINT "DeploymentEnvironment_previewTemplateEnvironmentId_fkey"
    REFERENCES "DeploymentEnvironment"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
    "previewRepositoryId" TEXT
    CONSTRAINT "DeploymentEnvironment_previewRepositoryId_fkey"
    REFERENCES "ProjectSource"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
    "previewPullRequestId" TEXT,
    "previewTargetLinkId" TEXT
    CONSTRAINT "DeploymentEnvironment_previewTargetLinkId_fkey"
    REFERENCES "DeploymentTargetLink"("id") ON DELETE RESTRICT ON UPDATE RESTRICT
    CONSTRAINT "DeploymentEnvironment_preview_relation_check" CHECK (
        ("purpose" = 'standard' AND "previewTemplateEnvironmentId" IS NULL AND "previewRepositoryId" IS NULL
            AND "previewPullRequestId" IS NULL AND "previewTargetLinkId" IS NULL)
        OR ("purpose" = 'preview' AND "previewTemplateEnvironmentId" IS NOT NULL AND "previewRepositoryId" IS NOT NULL
            AND "previewPullRequestId" IS NOT NULL AND "previewTargetLinkId" IS NOT NULL)
    ),
    CONSTRAINT "DeploymentEnvironment_values_check" CHECK ("revision" >= 1 AND "contentHeaderVersion" >= 1 AND "contentBodyVersion" >= 1 AND "protection" IN ('production', 'nonProduction') AND "purpose" IN ('standard', 'preview') AND "deployerMode" IN ('managers', 'members', 'chosen')),
    CONSTRAINT "DeploymentEnvironment_projectSourceId_fkey" FOREIGN KEY ("projectSourceId") REFERENCES "ProjectSource" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "DeploymentEnvironment_createdByAccountId_fkey" FOREIGN KEY ("createdByAccountId") REFERENCES "Account" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "DeploymentEnvironment_controllerMachineId_fkey" FOREIGN KEY ("controllerMachineId") REFERENCES "Machine" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "DeploymentEnvironment_buildMachineId_fkey" FOREIGN KEY ("buildMachineId") REFERENCES "Machine" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "DeploymentEnvironment_runtimeTargetLinkId_fkey" FOREIGN KEY ("runtimeTargetLinkId") REFERENCES "DeploymentTargetLink" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "DeploymentEnvironment_contentArtifactId_fkey" FOREIGN KEY ("contentArtifactId") REFERENCES "Artifact" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_DeploymentEnvironment" (
    "id", "projectSourceId", "createdByAccountId", "revision", "protection", "purpose", "deployerMode", "controllerMachineId", "buildMachineId", "runtimeTargetLinkId", "contentArtifactId", "contentHeaderVersion", "contentBodyVersion", "createdAt", "updatedAt", "deletedAt", "edgeMachineId", "pendingDeployContent", "referencedSavedSecretRevisions", "previewTemplateEnvironmentId", "previewRepositoryId", "previewPullRequestId", "previewTargetLinkId"
)
SELECT
    "id",
    "projectSourceId",
    "createdByAccountId",
    "revision",
    "protection",
    "purpose",
    "deployerMode",
    "controllerMachineId",
    "buildMachineId",
    "runtimeTargetLinkId",
    "contentArtifactId",
    "contentHeaderVersion",
    "contentBodyVersion",
    "createdAt",
    "updatedAt",
    "deletedAt",
    "edgeMachineId",
    "pendingDeployContent",
    "referencedSavedSecretRevisions",
    "previewTemplateEnvironmentId",
    "previewRepositoryId",
    "previewPullRequestId",
    "previewTargetLinkId"
FROM "DeploymentEnvironment";
DROP TABLE "DeploymentEnvironment";
ALTER TABLE "new_DeploymentEnvironment" RENAME TO "DeploymentEnvironment";
CREATE UNIQUE INDEX "DeploymentEnvironment_runtimeTargetLinkId_key" ON "DeploymentEnvironment"("runtimeTargetLinkId");
CREATE INDEX "DeploymentEnvironment_projectSourceId_deletedAt_id_idx" ON "DeploymentEnvironment"("projectSourceId", "deletedAt", "id");
CREATE INDEX "DeploymentEnvironment_controllerMachineId_deletedAt_id_idx" ON "DeploymentEnvironment"("controllerMachineId", "deletedAt", "id");
CREATE INDEX "DeploymentEnvironment_buildMachineId_deletedAt_id_idx" ON "DeploymentEnvironment"("buildMachineId", "deletedAt", "id");
CREATE INDEX "DeploymentEnvironment_edgeMachineId_deletedAt_id_idx" ON "DeploymentEnvironment"("edgeMachineId", "deletedAt", "id");
CREATE UNIQUE INDEX "DeploymentEnvironment_preview_live_key" ON "DeploymentEnvironment"
    ("previewTemplateEnvironmentId", "previewRepositoryId", "previewPullRequestId", "previewTargetLinkId")
    WHERE "purpose" = 'preview' AND "deletedAt" IS NULL;

CREATE TABLE "new_DeploymentEnvironmentDeployer" (
    "environmentId" TEXT NOT NULL,
    "principalKind" TEXT NOT NULL,
    "principalId" TEXT NOT NULL,
    "createdByAccountId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DeploymentEnvironmentDeployer_values_check" CHECK ("principalKind" IN ('account', 'teamGroup')),
    PRIMARY KEY ("environmentId", "principalKind", "principalId"),
    CONSTRAINT "DeploymentEnvironmentDeployer_environmentId_fkey" FOREIGN KEY ("environmentId") REFERENCES "DeploymentEnvironment" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "DeploymentEnvironmentDeployer_createdByAccountId_fkey" FOREIGN KEY ("createdByAccountId") REFERENCES "Account" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_DeploymentEnvironmentDeployer" (
    "environmentId", "principalKind", "principalId", "createdByAccountId", "createdAt"
)
SELECT
    "environmentId",
    "principalKind",
    "principalId",
    "createdByAccountId",
    "createdAt"
FROM "DeploymentEnvironmentDeployer";
DROP TABLE "DeploymentEnvironmentDeployer";
ALTER TABLE "new_DeploymentEnvironmentDeployer" RENAME TO "DeploymentEnvironmentDeployer";

CREATE TABLE "new_DeploymentTargetLink" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "environmentId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "role" TEXT NOT NULL,
    "sourceKind" TEXT NOT NULL,
    "hostTargetId" TEXT,
    "pluginId" TEXT,
    "contributionLocalId" TEXT,
    "targetKind" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "machineId" TEXT,
    "installationId" TEXT,
    "activeDeploymentId" TEXT,
    "detachedAt" DATETIME,
    "contentArtifactId" TEXT NOT NULL,
    "contentHeaderVersion" INTEGER NOT NULL,
    "contentBodyVersion" INTEGER NOT NULL,
    "createdByAccountId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "deletedAt" DATETIME,
    "predecessorTargetLinkId" TEXT
    REFERENCES "DeploymentTargetLink"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "DeploymentTargetLink_values_check" CHECK (
        "revision" >= 1 AND "contentHeaderVersion" >= 1 AND "contentBodyVersion" >= 1
        AND "state" IN ('none', 'configured', 'provisioned', 'deployed')
        AND (
            ("sourceKind" = 'host' AND "role" = 'runtime' AND "targetKind" = 'ownServer'
                AND "hostTargetId" IS NOT NULL
                AND "pluginId" IS NULL AND "contributionLocalId" IS NULL)
            OR ("sourceKind" = 'plugin' AND "role" IN ('runtime', 'data')
                AND "hostTargetId" IS NULL AND LENGTH(TRIM("targetKind")) > 0
                AND "pluginId" IS NOT NULL AND LENGTH(TRIM("pluginId")) > 0
                AND "contributionLocalId" IS NOT NULL AND LENGTH(TRIM("contributionLocalId")) > 0)
        )
    ),
    CONSTRAINT "DeploymentTargetLink_environmentId_fkey" FOREIGN KEY ("environmentId") REFERENCES "DeploymentEnvironment"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "DeploymentTargetLink_activeDeploymentId_fkey" FOREIGN KEY ("activeDeploymentId") REFERENCES "Deployment"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "DeploymentTargetLink_contentArtifactId_fkey" FOREIGN KEY ("contentArtifactId") REFERENCES "Artifact"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "DeploymentTargetLink_createdByAccountId_fkey" FOREIGN KEY ("createdByAccountId") REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "DeploymentTargetLink_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_DeploymentTargetLink" (
    "id", "environmentId", "revision", "role", "sourceKind", "hostTargetId", "pluginId", "contributionLocalId", "targetKind", "state", "machineId", "installationId", "activeDeploymentId", "detachedAt", "contentArtifactId", "contentHeaderVersion", "contentBodyVersion", "createdByAccountId", "createdAt", "updatedAt", "deletedAt", "predecessorTargetLinkId"
)
SELECT
    "id",
    "environmentId",
    "revision",
    "role",
    "sourceKind",
    "hostTargetId",
    "pluginId",
    "contributionLocalId",
    "targetKind",
    "state",
    "machineId",
    "installationId",
    "activeDeploymentId",
    "detachedAt",
    "contentArtifactId",
    "contentHeaderVersion",
    "contentBodyVersion",
    "createdByAccountId",
    "createdAt",
    "updatedAt",
    "deletedAt",
    "predecessorTargetLinkId"
FROM "DeploymentTargetLink";
DROP TABLE "DeploymentTargetLink";
ALTER TABLE "new_DeploymentTargetLink" RENAME TO "DeploymentTargetLink";
CREATE INDEX "DeploymentTargetLink_environmentId_role_deletedAt_id_idx" ON "DeploymentTargetLink"("environmentId", "role", "deletedAt", "id");
CREATE INDEX "DeploymentTargetLink_machineId_deletedAt_id_idx" ON "DeploymentTargetLink"("machineId", "deletedAt", "id");
CREATE INDEX "DeploymentTargetLink_pluginId_contributionLocalId_idx" ON "DeploymentTargetLink"("pluginId", "contributionLocalId");

CREATE TABLE "new_DeploymentDomain" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "environmentId" TEXT NOT NULL,
    "targetLinkId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "state" TEXT NOT NULL,
    "capturedPlacements" JSONB,
    "contentArtifactId" TEXT NOT NULL,
    "contentHeaderVersion" INTEGER NOT NULL,
    "contentBodyVersion" INTEGER NOT NULL,
    "createdByAccountId" TEXT,
    "observedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "deletedAt" DATETIME,
    CONSTRAINT "DeploymentDomain_values_check" CHECK ("revision" >= 1 AND "contentHeaderVersion" >= 1 AND "contentBodyVersion" >= 1 AND "state" IN ('pending', 'applying', 'active', 'warning', 'failed', 'removing')),
    CONSTRAINT "DeploymentDomain_environmentId_fkey" FOREIGN KEY ("environmentId") REFERENCES "DeploymentEnvironment" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "DeploymentDomain_targetLinkId_fkey" FOREIGN KEY ("targetLinkId") REFERENCES "DeploymentTargetLink" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "DeploymentDomain_contentArtifactId_fkey" FOREIGN KEY ("contentArtifactId") REFERENCES "Artifact" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "DeploymentDomain_createdByAccountId_fkey" FOREIGN KEY ("createdByAccountId") REFERENCES "Account" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_DeploymentDomain" (
    "id", "environmentId", "targetLinkId", "revision", "state", "capturedPlacements", "contentArtifactId", "contentHeaderVersion", "contentBodyVersion", "createdByAccountId", "observedAt", "createdAt", "updatedAt", "deletedAt"
)
SELECT
    "id",
    "environmentId",
    "targetLinkId",
    "revision",
    "state",
    "capturedPlacements",
    "contentArtifactId",
    "contentHeaderVersion",
    "contentBodyVersion",
    "createdByAccountId",
    "observedAt",
    "createdAt",
    "updatedAt",
    "deletedAt"
FROM "DeploymentDomain";
DROP TABLE "DeploymentDomain";
ALTER TABLE "new_DeploymentDomain" RENAME TO "DeploymentDomain";
CREATE INDEX "DeploymentDomain_environmentId_deletedAt_id_idx" ON "DeploymentDomain"("environmentId", "deletedAt", "id");
CREATE INDEX "DeploymentDomain_environmentId_state_id_idx" ON "DeploymentDomain"("environmentId", "state", "id");

CREATE TABLE "new_Deployment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "environmentId" TEXT NOT NULL,
    "targetLinkId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "operation" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "requestedByAccountId" TEXT,
    "actionOperationId" TEXT NOT NULL,
    "predecessorDeploymentId" TEXT,
    "rollbackOfDeploymentId" TEXT,
    "approvalId" TEXT,
    "cancelRequestedAt" DATETIME,
    "contentArtifactId" TEXT NOT NULL,
    "contentHeaderVersion" INTEGER NOT NULL,
    "contentBodyVersion" INTEGER NOT NULL,
    "requestedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" DATETIME,
    "settledAt" DATETIME,
    "promotedFromDeploymentId" TEXT
    REFERENCES "Deployment"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "acceptedControllerMachineId" TEXT,
    "acceptedControllerInstallationId" TEXT,
    "acceptedBuildMachineId" TEXT,
    "acceptedBuildInstallationId" TEXT,
    "teardownProof" JSONB,
    "acceptedRequestEnvelopeDigest" TEXT,
    CONSTRAINT "Deployment_values_check" CHECK ("revision" >= 1 AND "contentHeaderVersion" >= 1 AND "contentBodyVersion" >= 1 AND "operation" IN ('deploy', 'rollback', 'promote', 'teardown') AND "state" IN ('queued', 'waitingApproval', 'running', 'running_unverified', 'succeeded', 'failed', 'cancelled', 'outcome_unknown')),
    CONSTRAINT "Deployment_environmentId_fkey" FOREIGN KEY ("environmentId") REFERENCES "DeploymentEnvironment" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Deployment_targetLinkId_fkey" FOREIGN KEY ("targetLinkId") REFERENCES "DeploymentTargetLink" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Deployment_requestedByAccountId_fkey" FOREIGN KEY ("requestedByAccountId") REFERENCES "Account" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Deployment_predecessorDeploymentId_fkey" FOREIGN KEY ("predecessorDeploymentId") REFERENCES "Deployment" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Deployment_rollbackOfDeploymentId_fkey" FOREIGN KEY ("rollbackOfDeploymentId") REFERENCES "Deployment" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Deployment_contentArtifactId_fkey" FOREIGN KEY ("contentArtifactId") REFERENCES "Artifact" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_Deployment" (
    "id", "environmentId", "targetLinkId", "revision", "operation", "state", "requestKey", "requestedByAccountId", "actionOperationId", "predecessorDeploymentId", "rollbackOfDeploymentId", "approvalId", "cancelRequestedAt", "contentArtifactId", "contentHeaderVersion", "contentBodyVersion", "requestedAt", "startedAt", "settledAt", "promotedFromDeploymentId", "acceptedControllerMachineId", "acceptedControllerInstallationId", "acceptedBuildMachineId", "acceptedBuildInstallationId", "teardownProof", "acceptedRequestEnvelopeDigest"
)
SELECT
    "id",
    "environmentId",
    "targetLinkId",
    "revision",
    "operation",
    "state",
    "requestKey",
    "requestedByAccountId",
    "actionOperationId",
    "predecessorDeploymentId",
    "rollbackOfDeploymentId",
    "approvalId",
    "cancelRequestedAt",
    "contentArtifactId",
    "contentHeaderVersion",
    "contentBodyVersion",
    "requestedAt",
    "startedAt",
    "settledAt",
    "promotedFromDeploymentId",
    "acceptedControllerMachineId",
    "acceptedControllerInstallationId",
    "acceptedBuildMachineId",
    "acceptedBuildInstallationId",
    "teardownProof",
    "acceptedRequestEnvelopeDigest"
FROM "Deployment";
DROP TABLE "Deployment";
ALTER TABLE "new_Deployment" RENAME TO "Deployment";
CREATE INDEX "Deployment_environmentId_requestedAt_id_idx" ON "Deployment"("environmentId", "requestedAt", "id");
CREATE INDEX "Deployment_environmentId_state_id_idx" ON "Deployment"("environmentId", "state", "id");
CREATE INDEX "Deployment_actionOperationId_idx" ON "Deployment"("actionOperationId");
CREATE UNIQUE INDEX "Deployment_environmentId_requestKey_key" ON "Deployment"("environmentId", "requestKey");
CREATE INDEX "Deployment_acceptedControllerMachineId_state_id_idx" ON "Deployment"("acceptedControllerMachineId", "state", "id");
CREATE INDEX "Deployment_acceptedBuildMachineId_state_id_idx" ON "Deployment"("acceptedBuildMachineId", "state", "id");

PRAGMA foreign_keys=ON;
