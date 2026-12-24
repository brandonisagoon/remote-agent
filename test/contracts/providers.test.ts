import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { providerCheck } from "../../management/checks.ts";
import { listProviderModels } from "../../management/provider-models.ts";
import { repoRoot } from "../../test-support/repo.ts";

/** These name skill-composer's own harnesses, which aren't our providers. */
const EXCEPTIONS = ["lib/skills/compose.ts", "apps/desktop/renderer/src/pages/repository/skills-tab.tsx"];
const LISTS = /["'](?:codex|claude)["']\s*[|,]\s*["'](?:codex|claude)["']/;

test("the providers are listed only in types/runtime/provider.ts", () => {
  const files = ["apps", "lib", "management", "types"].flatMap((directory) =>
    [...new Bun.Glob(`${directory}/**/*.{ts,tsx}`).scanSync(repoRoot())]);
  expect(files.length).toBeGreaterThan(100);
  const found = files.filter((file) =>
    !/\.test\.tsx?$|node_modules/.test(file) && !EXCEPTIONS.includes(file)
    && LISTS.test(readFileSync(path.join(repoRoot(), file), "utf8")));
  expect(found).toEqual(["types/runtime/provider.ts"]);
});

describe("the Delta health check", () => {
  const previous = { cli: process.env.DELTA_CLI, fake: process.env.FAKE_DELTA_DIR };
  const directory = mkdtempSync(path.join(tmpdir(), "delta-check-"));
  afterEach(() => {
    for (const [name, value] of [["DELTA_CLI", previous.cli], ["FAKE_DELTA_DIR", previous.fake]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });

  test("reports whether Delta is installed and signed in", async () => {
    process.env.FAKE_DELTA_DIR = directory;
    process.env.DELTA_CLI = path.join(repoRoot(), "test-support/fake-delta.ts");
    expect(await providerCheck("delta")).toMatchObject({ id: "provider-delta", status: "ok" });

    writeFileSync(path.join(directory, "signed-out"), "");
    expect(await providerCheck("delta")).toMatchObject({ status: "fail", detail: "signed out", remedy: "sign in to Delta" });

    writeFileSync(path.join(directory, "closed"), "");
    expect(await providerCheck("delta")).toMatchObject({ status: "fail", detail: expect.stringContaining("could not reach the Delta app") });

    process.env.DELTA_CLI = path.join(directory, "missing");
    expect(await providerCheck("delta")).toMatchObject({ status: "fail", remedy: "install and authenticate the missing CLI" });
  });
});

test("Delta offers no model list rather than another provider's", () => {
  expect(listProviderModels("delta", {})).toEqual([]);
});
