export const API_BASE = import.meta.env.VITE_API_URL ?? "http://localhost:9000";

/** The message is for people. `status` is undefined when the server didn't answer. */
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

function reasonIn(body: unknown): string | undefined {
  return body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : undefined;
}

/** Calls the server as the signed-in user. Returns raw JSON: parse it with the route's contract. */
export async function apiFetch(path: string, { getToken, ...init }: { getToken: GetToken } & RequestInit): Promise<unknown> {
  const token = await getToken();
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...init,
      credentials: "omit",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
    });
  } catch {
    if (init.signal?.aborted) throw init.signal.reason;
    // Also what a tunnel's own error page looks like from here, because it lacks our server's CORS headers.
    throw new ApiError("The server isn't answering. Its machine may be asleep or offline.");
  }
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) throw new ApiError(REASONS[response.status] ?? reasonIn(body) ?? `The server answered ${response.status}.`, response.status);
  return body;
}
