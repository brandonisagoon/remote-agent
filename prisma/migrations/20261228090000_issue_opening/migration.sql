-- CreateTable
CREATE TABLE "IssueOpening" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "repositoryId" TEXT NOT NULL,
    "issueIdentifier" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'running',
    "steps" TEXT NOT NULL DEFAULT '[]',
    "error" TEXT,
    "processId" INTEGER,
    "processStartedAt" TEXT,
    "startedAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "IssueOpening_runId_key" ON "IssueOpening"("runId");

-- CreateIndex
CREATE UNIQUE INDEX "IssueOpening_repositoryId_issueIdentifier_key" ON "IssueOpening"("repositoryId", "issueIdentifier");
