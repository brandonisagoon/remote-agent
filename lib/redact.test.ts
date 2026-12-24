import { expect, test } from "bun:test";
import { redactCredentials } from "./redact.ts";

test.each([
  "NEON_API_KEY=hunter2",
  "DATABASE_PASSWORD = hunter2",
  "LINEAR_TOKEN: hunter2",
  '{"password":"hunter2 with spaces"}',
  "clientSecret='hunter2'",
  "Authorization: Bearer hunter2",
  "postgresql://user:hunter2@host/db",
])("hides the credential in %s", (line) => {
  expect(redactCredentials(line)).not.toContain("hunter2");
});

test("keeps the name of a credential and leaves other output alone", () => {
  expect(redactCredentials("NEON_API_KEY=hunter2 is wrong")).toBe("NEON_API_KEY=[redacted] is wrong");
  expect(redactCredentials("branch dev/one is busy: 3 tokens left")).toBe("branch dev/one is busy: 3 tokens left");
});
