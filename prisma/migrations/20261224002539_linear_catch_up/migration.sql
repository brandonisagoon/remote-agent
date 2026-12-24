-- AlterTable
ALTER TABLE "WebhookReceipt" ADD COLUMN "changeKey" TEXT;
ALTER TABLE "WebhookReceipt" ADD COLUMN "changedAt" DATETIME;

-- CreateTable
CREATE TABLE "LinearSyncCursor" (
    "webhookId" TEXT NOT NULL PRIMARY KEY,
    "position" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX "WebhookReceipt_webhookId_changeKey_idx" ON "WebhookReceipt"("webhookId", "changeKey");
