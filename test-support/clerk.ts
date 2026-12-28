import { generateKeyPairSync, sign } from "node:crypto";

import type { WebAppConfig } from "../lib/config.ts";

const newKeys = () => generateKeyPairSync("rsa", { modulusLength: 2048 });
const keys = newKeys(), otherKeys = newKeys();

export const webApp: WebAppConfig = {
  origin: "https://web.example.com",
  clerk: { jwtKey: keys.publicKey.export({ type: "spki", format: "pem" }).toString().trim(), userId: "user_owner" },
};

/** How Clerk marks a session token, as opposed to an OAuth or machine token. */
const SESSION_TOKEN = "cl_B7d4PD111AAA";

/** A session token like the ones Clerk gives the web app. `undefined` leaves a claim out. */
export function clerkToken(claims: Record<string, unknown> = {}, { forged = false } = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const content = `${encode({ alg: "RS256", typ: "JWT", kid: "ins_test", cat: SESSION_TOKEN })}.${encode({
    azp: webApp.origin, iss: "https://clerk.example.com", sid: "sess_test", sub: webApp.clerk.userId,
    iat: now, nbf: now - 10, exp: now + 60, ...claims,
  })}`;
  return `${content}.${sign("sha256", Buffer.from(content), (forged ? otherKeys : keys).privateKey).toString("base64url")}`;
}
