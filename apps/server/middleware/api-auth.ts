import type { MiddlewareHandler } from "hono";

import { verifyBearerToken } from "../security.ts";
import type { AppEnv } from "./context.ts";
import { verifyWebAppToken, WEB_APP_PATH } from "./web-app.ts";

/**
 * Guard the whole state API in one place rather than per route, so a new
 * /api route cannot be added without authentication by omission.
 *
 * Callers need the API key. Only the web app's routes also accept its owner's
 * sign-in, and only if the machine's config sets that up.
 */
export function apiAuthMiddleware(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const { apiKey, webApp } = c.get("config");
    const authorization = c.req.header("authorization") ?? null;
    if (verifyBearerToken(authorization, apiKey)) return next();
    if (webApp && authorization?.startsWith("Bearer ") && c.req.path.startsWith(WEB_APP_PATH)) {
      const visitor = await verifyWebAppToken(authorization.slice("Bearer ".length), webApp);
      if (visitor?.userId === webApp.clerk.userId) return next();
      // Tells the page to say so, rather than to ask for another sign-in.
      if (visitor) return c.json({ error: "This account isn't allowed" }, 403);
    }
    return c.json({ error: "Unauthorized" }, 401);
  };
}
