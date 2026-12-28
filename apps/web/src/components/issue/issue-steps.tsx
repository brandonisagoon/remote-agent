import type { IssueOpeningResponse } from "@remote-agent/shared-types";

/** The last step is still going, or is the one that failed. */
export function IssueSteps({ steps, state }: Pick<IssueOpeningResponse, "steps" | "state">) {
  if (!steps.length) return null;
  return (
    <ol aria-live="polite" className="border-t">
      {steps.map(({ message }, index) => {
        const last = index === steps.length - 1 ? state : undefined;
        return (
          <li key={index} className={`flex gap-2.5 border-b py-2 ${last ? "font-semibold" : "text-muted"}`}>
            <span aria-hidden className="grid h-6 w-4 flex-none place-items-center">
              {last === "running" ? <span className="size-2.5 rounded-full bg-current motion-safe:animate-pulse" /> : last === "failed" ? "✕" : "✓"}
            </span>
            <span className="min-w-0 break-words">{message}</span>
          </li>
        );
      })}
    </ol>
  );
}
