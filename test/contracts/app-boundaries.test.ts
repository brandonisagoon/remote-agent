import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";

import { repoRoot } from "../../test-support/repo.ts";

const ROOT = repoRoot();

/** The kernel the desktop app and CLI may reach. `lib/` is only the shared
    kernel (config, skills, machines) — Prisma, services, integrations,
    workers, and Hono live under apps/server and are server-only. This test
    is the enforcement the flat single-package layout doesn't get from
    package boundaries. */
const KERNEL_PREFIXES = [
  "lib/",
  "management/",
  "types/",
  "remote-agent.config.example.json",
  "remote-agent.config.schema.json",
];

function tsFiles(directory: string): string[] {
  const collected: string[] = [];
  for (const entry of readdirSync(directory)) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "node_modules") continue;
      collected.push(...tsFiles(full));
    } else if (/\.(ts|tsx|mts)$/.test(entry)) {
      collected.push(full);
    }
  }
  return collected;
}

const IMPORT_RE = /(?:from|import)\s*\(?\s*["'](\.\.?\/[^"']+)["']/g;

/** Walks the app's import graph TRANSITIVELY: a kernel file that itself
    reaches into apps/server would silently drag the server into an app
    bundle, so kernel files reachable from an app are checked too. */
function violations(appDirectory: string): string[] {
  const found: string[] = [];
  const visited = new Set<string>();
  const queue = tsFiles(path.join(ROOT, appDirectory)).map((file) =>
    path.relative(ROOT, file).replace(/\\/g, "/"),
  );
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    const source = readFileSync(path.join(ROOT, file), "utf8");
    for (const match of source.matchAll(IMPORT_RE)) {
      const resolved = path
        .relative(ROOT, path.resolve(ROOT, path.dirname(file), match[1]!))
        .replace(/\\/g, "/");
      if (resolved.startsWith("out/")) continue; // build products (preload cjs)
      const inApp = resolved.startsWith(`${appDirectory}/`);
      const inKernel = KERNEL_PREFIXES.some(
        (prefix) => resolved === prefix || resolved.startsWith(prefix),
      );
      if (!inApp && !inKernel) {
        found.push(`${file} -> ${resolved}`);
        continue;
      }
      if (/\.(ts|tsx|mts)$/.test(resolved)) queue.push(resolved);
    }
  }
  return found;
}

/** What a file imports, and what those files import, as paths and package names. */
function reached(entry: string): string[] {
  const files = new Set([entry]);
  for (const file of files) {
    if (!/\.tsx?$/.test(file)) continue;
    for (const { path: name } of new Bun.Transpiler({ loader: "tsx" }).scanImports(readFileSync(path.join(ROOT, file), "utf8"))) {
      files.add(name === "@remote-agent/shared-types" ? "packages/shared-types/index.ts"
        : name.startsWith(".") ? path.join(path.dirname(file), /\.tsx?$/.test(name) ? name : `${name}.ts`) : name);
    }
  }
  return [...files];
}

describe("app dependency boundaries", () => {
  test("the desktop app only reaches the kernel", () => {
    expect(violations("apps/desktop")).toEqual([]);
  });

  test("the CLI only reaches the kernel", () => {
    expect(violations("apps/cli")).toEqual([]);
  });

  // The agent host becomes its own process, so it can't use the server's database or code.
  test("the agent host only reaches the kernel", () => {
    expect(violations("apps/host")).toEqual([]);
    for (const file of tsFiles(path.join(ROOT, "apps/host"))) expect(readFileSync(file, "utf8")).not.toMatch(/prisma/i);
  });

  test("delta-acp only reaches the kernel", () => {
    expect(violations("apps/delta-acp").filter((found) => !found.endsWith("-> package.json"))).toEqual([]);
  });

  test("the web app only reaches the server's contracts", () => {
    for (const file of tsFiles(path.join(ROOT, "apps/web/src"))) {
      const imports = new Bun.Transpiler({ loader: "tsx" }).scanImports(readFileSync(file, "utf8"));
      for (const { path: name } of imports) {
        if (name.startsWith("@remote-agent/")) expect(["@remote-agent/server/contracts", "@remote-agent/shared-types"]).toContain(name);
        if (name.startsWith("..")) expect(path.resolve(path.dirname(file), name)).toStartWith(path.join(ROOT, "apps/web/"));
      }
    }
    // They end up in a browser, so they reach nothing but each other and Zod.
    const outside = reached("apps/server/contracts.ts").filter((name) =>
      name !== "zod" && name !== "apps/server/contracts.ts" && !name.endsWith(".contract.ts") && !name.startsWith("packages/shared-types/"));
    expect(outside).toEqual([]);
  });

  test("the server's contracts are all exported to its clients", () => {
    const exported = reached("apps/server/contracts.ts");
    expect(tsFiles(path.join(ROOT, "apps/server/routes")).map((file) => path.relative(ROOT, file))
      .filter((file) => file.endsWith(".contract.ts") && !exported.includes(file))).toEqual([]);
  });
});
