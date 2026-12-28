import { expect, test } from "bun:test";

import { truncateMiddle } from "./truncate-middle.ts";

test("long names lose their middle, and never get longer than allowed", () => {
  expect(truncateMiddle("color-art-1", 11)).toBe("color-art-1");
  expect(truncateMiddle("test-open-an-issue-with-wo-art-159", 24)).toBe("test-open-an…-wo-art-159");
  expect(truncateMiddle("abcdef", 5)).toBe("ab…ef");
});
