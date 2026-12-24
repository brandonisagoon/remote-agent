import { z } from "zod";

/** Every provider. How each one differs is in lib/providers.ts. */
export const PROVIDER_IDS = ["codex", "claude", "delta"] as const;
export const ProviderIdSchema = z.enum(PROVIDER_IDS);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

/** The session router asks one question per event. Delta would keep a thread for each. */
export const RouterProviderIdSchema = ProviderIdSchema.exclude(["delta"]);
export type RouterProviderId = z.infer<typeof RouterProviderIdSchema>;

/** Reads a stored value. Anything unknown is a session from before providers were recorded. */
export function storedProviderId(value: string): ProviderId {
  return ProviderIdSchema.safeParse(value).data ?? "codex";
}
