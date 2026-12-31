CREATE TABLE `SavedSecretRevealEvent` (
    `id` VARCHAR(191) NOT NULL,
    `resourceId` VARCHAR(191) NOT NULL,
    `resourceRevision` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `outcome` VARCHAR(191) NOT NULL,

    INDEX `SavedSecretRevealEvent_resource_time_idx`(`resourceId`, `createdAt`, `id`),
    PRIMARY KEY (`id`),
    CONSTRAINT `SavedSecretRevealEvent_resourceId_fkey` FOREIGN KEY (`resourceId`) REFERENCES `SavedSecretResource`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
