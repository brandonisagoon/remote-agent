import { assertRequestActive, enterRequestStage } from "../../request-lifetime.ts";
import { AsyncLocalStorage } from "node:async_hooks";

export type PreparationStage = "activity" | "activity-history" | "activity-session" | "fingerprint" | "retained-archives" | "source";
const currentStage = new AsyncLocalStorage<PreparationStage>();

/** Time one named part of a bounded request, and stop it when the request is over. */
export async function preparationStage<T>(stage: PreparationStage, work: () => Promise<T>): Promise<T> {
  assertRequestActive();
  // A dependency wrapper may call an already-instrumented implementation. Count that stage once.
  if (currentStage.getStore() === stage) { const result = await work(); assertRequestActive(); return result; }
  const leave = enterRequestStage(stage);
  try {
    const result = await currentStage.run(stage, work);
    assertRequestActive();
    return result;
  } finally { leave(); }
}
