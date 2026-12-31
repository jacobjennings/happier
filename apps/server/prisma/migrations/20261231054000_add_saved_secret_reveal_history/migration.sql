CREATE TABLE "SavedSecretRevealEvent" (
    "id" TEXT NOT NULL,
    "resourceId" TEXT NOT NULL,
    "resourceRevision" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "outcome" TEXT NOT NULL,

    CONSTRAINT "SavedSecretRevealEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SavedSecretRevealEvent_resourceId_fkey" FOREIGN KEY ("resourceId") REFERENCES "SavedSecretResource"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "SavedSecretRevealEvent_resource_time_idx" ON "SavedSecretRevealEvent"("resourceId", "createdAt", "id");
