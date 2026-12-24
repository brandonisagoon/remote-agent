-- AlterTable
ALTER TABLE "RuntimeSession" ADD COLUMN "hostId" TEXT;

-- CreateTable
CREATE TABLE "HostInstance" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "version" TEXT NOT NULL,
    "folder" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
