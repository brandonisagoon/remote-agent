import { ApiError } from "@/lib/api/fetch";

/** Anything else is an answer that doesn't match its contract. */
export function errorMessage(error: Error): string {
  return error instanceof ApiError ? error.message : "The server answered with something this page doesn't understand. One of them may need an update.";
}

export function hasStatus(error: Error | null, ...statuses: number[]): boolean {
  return error instanceof ApiError && error.status !== undefined && statuses.includes(error.status);
}
