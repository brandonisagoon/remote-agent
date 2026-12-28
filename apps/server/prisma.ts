import { PrismaClient } from "../../generated/prisma/client.ts";
import { DiagnosticPrismaLibSql } from "./database-diagnostic.ts";

/**
 * Prisma over libSQL.
 *
 * Deliberately NOT @prisma/adapter-better-sqlite3: better-sqlite3 is a native
 * Node addon that fails under Bun with ERR_DLOPEN_FAILED
 * (https://github.com/oven-sh/bun/issues/4290). libSQL is the adapter that
 * actually works on this runtime.
 *
 * The pinned adapter is patched to reuse its mutex-protected connection for
 * file transactions. Upstream libSQL detaches a native connection per
 * transaction without releasing it deterministically (libsql-client-ts#350),
 * which exhausted handles and stalled webhook launches. Keep the patch until
 * an upstream replacement passes prisma.test.ts without forced GC.
 *
 * The patch also takes the write lock when a transaction begins. If another
 * process writes after a transaction's first read, SQLite refuses its write
 * without waiting for the busy timeout.
 */
export function createPrismaClient(databaseUrl: string): PrismaClient {
  const adapter = new DiagnosticPrismaLibSql({ url: databaseUrl });
  return new PrismaClient({ adapter });
}

/**
 * WAL lets a reader run while a writer holds the file, which matters because
 * webhook handling and the state API touch the database concurrently. The
 * busy timeout stops a brief writer lock from surfacing as a 500.
 */
export async function applyPragmas(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe("PRAGMA journal_mode = WAL");
  await prisma.$executeRawUnsafe("PRAGMA busy_timeout = 5000");
  await prisma.$executeRawUnsafe("PRAGMA foreign_keys = ON");
}
