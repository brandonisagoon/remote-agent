-- CreateTable
CREATE TABLE "InterruptedTurn" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sessionId" TEXT NOT NULL,
    "turnId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'pending',
    "instructionId" TEXT,
    "continuationTurnId" TEXT,
    "reattach" BOOLEAN NOT NULL DEFAULT false,
    "continuedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "InterruptedTurn_turnId_key" ON "InterruptedTurn"("turnId");

-- CreateIndex
CREATE UNIQUE INDEX "InterruptedTurn_continuationTurnId_key" ON "InterruptedTurn"("continuationTurnId");

-- CreateIndex
CREATE INDEX "InterruptedTurn_sessionId_state_idx" ON "InterruptedTurn"("sessionId", "state");

-- CreateIndex
CREATE INDEX "InterruptedTurn_state_idx" ON "InterruptedTurn"("state");

-- Deliveries already unknown before this existed may be weeks old. They keep waiting for the owner.
INSERT INTO "InterruptedTurn" ("id", "sessionId", "turnId", "reason", "attempts", "state", "instructionId", "updatedAt")
SELECT lower(hex(randomblob(16))), "sessionId", COALESCE("executionRequestId", "id"), 'crash', 1, 'dismissed', "id", CURRENT_TIMESTAMP
FROM "RuntimeInstruction" WHERE "state" = 'unknown';
