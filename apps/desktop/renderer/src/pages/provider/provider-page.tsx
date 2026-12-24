import type { ServiceFile } from "../../../../../../lib/config.ts";
import { PROVIDERS } from "../../../../../../lib/providers.ts";
import type { ProviderId } from "../../../../../../types/runtime/index.ts";
import { Field } from "@renderer/components/field.tsx";
import { PageHeading } from "@renderer/components/page-heading.tsx";
import { SettingsCard, SettingsSection } from "@renderer/components/settings-section.tsx";
import { Accordion } from "@renderer/components/ui/accordion.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "@renderer/components/ui/tooltip.tsx";
import { PROVIDER_LABELS } from "@renderer/lib/sidebar-items.ts";
import type { Mutate } from "@renderer/lib/types.ts";

export function ProviderPage({ id, value, mutate }: { id: string; value: ServiceFile; mutate: Mutate }) {
  const providerId = id as ProviderId;
  const provider = value.providers[providerId];
  if (!provider) return <PageHeading title="Provider not found" description={id} />;
  return (
    <Accordion type="multiple" defaultValue={["launch"]} className="-mt-4">
      <SettingsSection
        value="launch"
        title="Launch Command"
        description={`How acpx launches ${PROVIDER_LABELS[id] ?? id} for agent sessions.`}
      >
        <SettingsCard>
          <Field
            label="Command Override"
            value={provider.command?.join(" ") ?? ""}
            placeholder={PROVIDERS[providerId].adapter}
            inputClassName="font-mono"
            description={
              <>
                By default, acpx launches the {PROVIDER_LABELS[id] ?? id}'s process with{" "}
                <code className="bg-muted rounded px-1 py-0.5 font-mono text-[11px]">
                  {PROVIDERS[providerId].adapter}
                </code>{" "}
                via{" "}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="cursor-help underline decoration-dotted underline-offset-2">
                      stdio
                    </span>
                  </TooltipTrigger>
                  <TooltipContent className="max-w-64">
                    ACP adapters exchange structured protocol messages over standard input/output
                    streams, rather than an interactive CLI.
                  </TooltipContent>
                </Tooltip>
                .
              </>
            }
            onChange={(next) =>
              mutate((file) => {
                const parts = next.split(/\s+/).filter(Boolean);
                file.providers[providerId] = parts.length > 0 ? { command: parts } : {};
              })
            }
          />
        </SettingsCard>
      </SettingsSection>
    </Accordion>
  );
}
