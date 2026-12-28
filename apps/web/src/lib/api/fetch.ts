import type { z } from "zod";

export const API_BASE = import.meta.env.VITE_API_URL ?? "http://localhost:9000";

/** `status` is undefined when the server didn't answer. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Clerk's own, which caches the short-lived token and renews it. */
export type GetToken = () => Promise<string | null>;

/** For answers that say too little to someone looking at the page. */
const REASONS: Record<number, string> = {
  401: "The server doesn't accept this sign-in. Check machine.server.webApp in its config.",
  404: "The server doesn't have this repository, or the repository's config has no commands for issues.",
};

/** Calls the server as the signed-in user, and checks its answer. */
export async function apiFetch<T>(
  path: string,
  { schema, getToken, ...init }: { schema: z.ZodType<T>; getToken: GetToken } & RequestInit,
): Promise<T> {
  const token = await getToken();
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...init,
      credentials: "omit",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  } catch {
    if (init.signal?.aborted) throw init.signal.reason;
    // Also what a tunnel's own error page looks like from here, because it lacks our server's CORS headers.
    throw new ApiError("The server isn't answering. Its machine may be asleep or offline.");
  }
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const reason = body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : undefined;
    throw new ApiError(REASONS[response.status] ?? reason ?? `The server answered ${response.status}.`, response.status);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ApiError("The server answered with something this page doesn't understand. One of them may need an update.", response.status);
  return parsed.data;
}
