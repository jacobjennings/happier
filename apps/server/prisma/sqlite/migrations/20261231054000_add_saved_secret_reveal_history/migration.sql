CREATE TABLE "SavedSecretRevealEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "resourceId" TEXT NOT NULL,
    "resourceRevision" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "outcome" TEXT NOT NULL,

    CONSTRAINT "SavedSecretRevealEvent_resourceId_fkey" FOREIGN KEY ("resourceId") REFERENCES "SavedSecretResource"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "SavedSecretRevealEvent_resource_time_idx" ON "SavedSecretRevealEvent"("resourceId", "createdAt", "id");
