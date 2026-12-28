import type { IssueStep } from "@remote-agent/shared-types";

export function IssueSteps({ steps, running }: { steps: IssueStep[]; running: boolean }) {
  if (!steps.length) return null;
  return (
    <ol aria-live="polite" className="border-t">
      {steps.map(({ message }, index) => {
        const isCurrent = running && index === steps.length - 1;
        return (
          <li key={index} className={`flex gap-2.5 border-b py-2 ${isCurrent ? "font-semibold" : "text-muted"}`}>
            <span aria-hidden className="grid h-6 w-4 flex-none place-items-center">
              {isCurrent ? <span className="size-2.5 rounded-full bg-current motion-safe:animate-pulse" /> : "✓"}
            </span>
            <span className="min-w-0 break-words">{message}</span>
          </li>
        );
      })}
    </ol>
  );
}
