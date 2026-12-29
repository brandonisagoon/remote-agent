import { expect, test } from "bun:test";
import { DesktopUrlSchema, WebUrlSchema } from "@remote-agent/shared-types";

import { OpenSearchSchema } from "./open-search.ts";

test("the address gives a repository and an issue", () => {
  expect(OpenSearchSchema.parse({ repository: "artifact-proxy", issue: " art-1 " })).toEqual({ repository: "artifact-proxy", issue: "ART-1" });
  expect(OpenSearchSchema.parse({})).toEqual({});
});

test.each([["../sessions", "ART-1/../.."], ["Proxy", "ART"], ["", "--help"], [["a"], 1], ["a/b", "ART-1?x"]])("%p and %p count as missing", (repository, issue) => {
  expect(OpenSearchSchema.parse({ repository, issue })).toEqual({ repository: undefined, issue: undefined });
});

test("only links that can't run anything in the page are followed", () => {
  for (const url of ["zed://ssh/x", "vscode://vscode-remote/x", "delta://thread/x"]) expect(DesktopUrlSchema.safeParse(url).success).toBe(true);
  for (const url of ["https://linear.app/x", "javascript:alert(1)", " javascript:alert(1)", "data:text/html,x", "file:///etc", "vbscript:x", "/x", ""]) expect(DesktopUrlSchema.safeParse(url).success).toBe(false);
  expect(WebUrlSchema.safeParse("zed://x").success).toBe(false);
});
