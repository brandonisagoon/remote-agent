import { PROVIDERS } from "../../../../../../../lib/providers.ts";
import type { SessionRuntime } from "../../../../../../../types/sessions/index.ts";

export function buildAgentIssueTitle(
  runtime: SessionRuntime,
  sourceIssueIdentifier: string | null,
): string {
  const harness = PROVIDERS[runtime.harness].trackerLabel;
  const role =
    runtime.role[0]!.toUpperCase() + runtime.role.slice(1);
  const suffix = runtime.sessionKey.slice(-8);
  return `${sourceIssueIdentifier ?? "Unrelated"} · ${role} · ${harness} · ${suffix}`;
}
