import { verifyToken } from "@clerk/backend";
import type { MiddlewareHandler } from "hono";
import { cors } from "hono/cors";

import type { WebAppConfig } from "../../../lib/config.ts";
import type { AppEnv } from "./context.ts";

/** The only routes a browser can use. Everything else needs the API key, which a browser can't keep secret. */
export const WEB_APP_PATH = "/api/issues/";

export function webAppCorsMiddleware({ origin }: WebAppConfig): MiddlewareHandler<AppEnv> {
  return cors({
    origin: (requested) => (requested === origin ? origin : null),
    allowMethods: ["GET", "POST"],
    allowHeaders: ["Authorization", "Content-Type"],
    maxAge: 600,
  });
}

/** Who a Clerk session token belongs to, or null if it isn't a valid one made for our web app. */
export async function verifyWebAppToken(token: string, { origin, clerk }: WebAppConfig): Promise<{ userId: string } | null> {
  try {
    const claims = await verifyToken(token, { jwtKey: clerk.jwtKey, authorizedParties: [origin] });
    // Clerk accepts a token that names no origin.
    if (claims.azp !== origin) return null;
    // Clerk also accepts its JWT template tokens, which are made to be given to other services. They have no session.
    if (!claims.sid) return null;
    // Clerk still wants something from them, such as a second factor.
    if (claims.sts === "pending") return null;
    return { userId: claims.sub };
  } catch {
    return null;
  }
}
