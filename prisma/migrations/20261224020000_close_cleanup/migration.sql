-- CreateTable
CREATE TABLE "CloseCleanup" (
    "taskId" TEXT NOT NULL PRIMARY KEY,
    "issueId" TEXT NOT NULL,
    "requestedAt" DATETIME NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRunAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "detail" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "CloseCleanup_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "RemoteTask" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "CloseCleanup_state_nextRunAt_idx" ON "CloseCleanup"("state", "nextRunAt");
