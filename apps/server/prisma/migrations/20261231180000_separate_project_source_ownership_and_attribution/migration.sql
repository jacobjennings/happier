-- Replace the former creator-owned lifetime with the current Account owner FK.
ALTER TABLE "ProjectSource" ADD COLUMN "ownerAccountId" TEXT, ADD COLUMN "ownerTeamId" TEXT;
UPDATE "ProjectSource"
SET "ownerAccountId" = CASE
        WHEN "owner" IS NULL OR jsonb_typeof("owner") = 'null' THEN "createdByAccountId"
        WHEN "owner" = jsonb_build_object('kind', 'account', 'accountId', "owner"->>'accountId') THEN "owner"->>'accountId'
    END,
    "ownerTeamId" = CASE
        WHEN "owner" = jsonb_build_object('kind', 'team', 'teamId', "owner"->>'teamId') THEN "owner"->>'teamId'
    END;
CREATE INDEX "ProjectSource_ownerAccountId_id_idx" ON "ProjectSource" ("ownerAccountId", "id");
ALTER TABLE "ProjectSource" ADD CONSTRAINT "ProjectSource_ownerAccountId_fkey" FOREIGN KEY ("ownerAccountId") REFERENCES "Account" ("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ProjectSource" DROP COLUMN "owner";

-- Account deletion clears attribution. Resource custody foreign keys still restrict deletion.
ALTER TABLE "ProjectSource" DROP CONSTRAINT "ProjectSource_createdByAccountId_fkey";
ALTER TABLE "ProjectSource" ALTER COLUMN "createdByAccountId" DROP NOT NULL;
ALTER TABLE "ProjectSource" ADD CONSTRAINT "ProjectSource_createdByAccountId_fkey" FOREIGN KEY ("createdByAccountId") REFERENCES "Account" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "DeploymentEnvironment" DROP CONSTRAINT "DeploymentEnvironment_createdByAccountId_fkey";
ALTER TABLE "DeploymentEnvironment" ALTER COLUMN "createdByAccountId" DROP NOT NULL;
ALTER TABLE "DeploymentEnvironment" ADD CONSTRAINT "DeploymentEnvironment_createdByAccountId_fkey" FOREIGN KEY ("createdByAccountId") REFERENCES "Account" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "DeploymentEnvironmentDeployer" DROP CONSTRAINT "DeploymentEnvironmentDeployer_createdByAccountId_fkey";
ALTER TABLE "DeploymentEnvironmentDeployer" ALTER COLUMN "createdByAccountId" DROP NOT NULL;
ALTER TABLE "DeploymentEnvironmentDeployer" ADD CONSTRAINT "DeploymentEnvironmentDeployer_createdByAccountId_fkey" FOREIGN KEY ("createdByAccountId") REFERENCES "Account" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "DeploymentTargetLink" DROP CONSTRAINT "DeploymentTargetLink_createdByAccountId_fkey";
ALTER TABLE "DeploymentTargetLink" ALTER COLUMN "createdByAccountId" DROP NOT NULL;
ALTER TABLE "DeploymentTargetLink" ADD CONSTRAINT "DeploymentTargetLink_createdByAccountId_fkey" FOREIGN KEY ("createdByAccountId") REFERENCES "Account" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "DeploymentDomain" DROP CONSTRAINT "DeploymentDomain_createdByAccountId_fkey";
ALTER TABLE "DeploymentDomain" ALTER COLUMN "createdByAccountId" DROP NOT NULL;
ALTER TABLE "DeploymentDomain" ADD CONSTRAINT "DeploymentDomain_createdByAccountId_fkey" FOREIGN KEY ("createdByAccountId") REFERENCES "Account" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Deployment" DROP CONSTRAINT "Deployment_requestedByAccountId_fkey";
ALTER TABLE "Deployment" ALTER COLUMN "requestedByAccountId" DROP NOT NULL;
ALTER TABLE "Deployment" ADD CONSTRAINT "Deployment_requestedByAccountId_fkey" FOREIGN KEY ("requestedByAccountId") REFERENCES "Account" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
