-- Replace the former creator-owned lifetime with the current Account owner FK.
ALTER TABLE `ProjectSource` ADD COLUMN `ownerAccountId` VARCHAR(191), ADD COLUMN `ownerTeamId` VARCHAR(191);
UPDATE `ProjectSource`
SET `ownerAccountId` = CASE
        WHEN `owner` IS NULL OR JSON_TYPE(`owner`) = 'NULL' THEN `createdByAccountId`
        WHEN JSON_TYPE(JSON_EXTRACT(`owner`, '$.accountId')) = 'STRING'
            AND `owner` = JSON_OBJECT('kind', 'account', 'accountId', JSON_EXTRACT(`owner`, '$.accountId'))
            THEN JSON_UNQUOTE(JSON_EXTRACT(`owner`, '$.accountId'))
    END,
    `ownerTeamId` = CASE
        WHEN JSON_TYPE(JSON_EXTRACT(`owner`, '$.teamId')) = 'STRING'
            AND `owner` = JSON_OBJECT('kind', 'team', 'teamId', JSON_EXTRACT(`owner`, '$.teamId'))
            THEN JSON_UNQUOTE(JSON_EXTRACT(`owner`, '$.teamId'))
    END;
CREATE INDEX `ProjectSource_ownerAccountId_id_idx` ON `ProjectSource` (`ownerAccountId`, `id`);
ALTER TABLE `ProjectSource` ADD CONSTRAINT `ProjectSource_ownerAccountId_fkey` FOREIGN KEY (`ownerAccountId`) REFERENCES `Account` (`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `ProjectSource` DROP COLUMN `owner`;

-- Account deletion clears attribution. Resource custody foreign keys still restrict deletion.
ALTER TABLE `ProjectSource` DROP FOREIGN KEY `ProjectSource_createdByAccountId_fkey`;
ALTER TABLE `ProjectSource` MODIFY COLUMN `createdByAccountId` VARCHAR(191) NULL;
ALTER TABLE `ProjectSource` ADD CONSTRAINT `ProjectSource_createdByAccountId_fkey` FOREIGN KEY (`createdByAccountId`) REFERENCES `Account` (`id`) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE `DeploymentEnvironment` DROP FOREIGN KEY `DeploymentEnvironment_createdByAccountId_fkey`;
ALTER TABLE `DeploymentEnvironment` MODIFY COLUMN `createdByAccountId` VARCHAR(191) NULL;
ALTER TABLE `DeploymentEnvironment` ADD CONSTRAINT `DeploymentEnvironment_createdByAccountId_fkey` FOREIGN KEY (`createdByAccountId`) REFERENCES `Account` (`id`) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE `DeploymentEnvironmentDeployer` DROP FOREIGN KEY `DeploymentEnvironmentDeployer_createdByAccountId_fkey`;
ALTER TABLE `DeploymentEnvironmentDeployer` MODIFY COLUMN `createdByAccountId` VARCHAR(191) NULL;
ALTER TABLE `DeploymentEnvironmentDeployer` ADD CONSTRAINT `DeploymentEnvironmentDeployer_createdByAccountId_fkey` FOREIGN KEY (`createdByAccountId`) REFERENCES `Account` (`id`) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE `DeploymentTargetLink` DROP FOREIGN KEY `DeploymentTargetLink_createdByAccountId_fkey`;
ALTER TABLE `DeploymentTargetLink` MODIFY COLUMN `createdByAccountId` VARCHAR(191) NULL;
ALTER TABLE `DeploymentTargetLink` ADD CONSTRAINT `DeploymentTargetLink_createdByAccountId_fkey` FOREIGN KEY (`createdByAccountId`) REFERENCES `Account` (`id`) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE `DeploymentDomain` DROP FOREIGN KEY `DeploymentDomain_createdByAccountId_fkey`;
ALTER TABLE `DeploymentDomain` MODIFY COLUMN `createdByAccountId` VARCHAR(191) NULL;
ALTER TABLE `DeploymentDomain` ADD CONSTRAINT `DeploymentDomain_createdByAccountId_fkey` FOREIGN KEY (`createdByAccountId`) REFERENCES `Account` (`id`) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE `Deployment` DROP FOREIGN KEY `Deployment_requestedByAccountId_fkey`;
ALTER TABLE `Deployment` MODIFY COLUMN `requestedByAccountId` VARCHAR(191) NULL;
ALTER TABLE `Deployment` ADD CONSTRAINT `Deployment_requestedByAccountId_fkey` FOREIGN KEY (`requestedByAccountId`) REFERENCES `Account` (`id`) ON DELETE SET NULL ON UPDATE CASCADE;
