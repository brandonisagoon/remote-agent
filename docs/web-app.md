# Web app

`apps/web` opens a repository's issue from any device. `/open?repository=<id>&issue=<ID>` is a command bar: Enter starts the issue, and its first link opens by itself once it's ready. After that, the bar lists its links. The server runs the repository's own commands for all of that, and never starts an agent.

One server and one web app serve every repository. The address says which one, so adding a repository only takes its own config.

## The repository's commands

Set these in the repository's `.remote-agent.config.json`. They're read when the server starts.

```json
{
  "issues": {
    "status": ["bun", "scripts/issue.ts", "status"],
    "open": ["bun", "scripts/issue.ts", "open"],
    "app": ["bun", "scripts/issue.ts", "app"]
  }
}
```

The server runs each one from the checkout root, without a shell, with the issue's identifier (such as `ART-1`) as the last argument. Stdout is JSON lines, and other lines are ignored. Stderr is for people: its last lines are shown when a command fails, with credentials removed.

- **`status`** changes nothing and has 30 seconds. Its last line is `{"title", "status", "url", "closed", "ready", "links"}`. `ready` means that nothing is left to open. Each link is `{"label", "url", "desktop"}`, where the URL is `http(s):`, `zed:` or `delta:`, and `desktop: true` hides it on phones. Put the one to open by itself first.
- **`open`** makes whatever the issue needs, and must be safe to run again. It prints `{"step", "message"}` as it goes. The last step is `done`, or `error` with the reason as its message. A step named `issue` isn't shown. It's stopped after 30 minutes.
- **`app`** is optional and has 5 minutes. Its last line is `{"url"}`, a link that opens the issue's app signed in, once.

An opening goes on while the server restarts or updates, and its state is in the `IssueOpening` table. Openings need `ps`, so they work on macOS and Linux only.

## API

- `GET /api/issues/:repositoryId/:issue`: `{ issue, opening, links, hasApp }`. `issue.state` is `closed`, `new`, `running`, `failed` or `ready`. `opening` is the last run of `open` with its steps and error, or null.
- `POST` to the same path starts it and answers 202. Repeating it is safe.
- `POST .../app`: 200 with `{"url"}`, or 202 with `{"pending": true}` when the app needs longer than 50 seconds. Ask again. Each link goes to one request.

The contracts are the `*.contract.ts` files in `apps/server/routes/issues`.

## Sign-in

A browser can't keep the API key secret, so the web app sends its Clerk session token instead. The server accepts one only on `/api/issues/*`, only from one origin and only for one user. It checks the token with Clerk's public key, without calling Clerk. This is off until the machine's config has all of:

```json
{
  "machine": {
    "server": {
      "webApp": {
        "origin": "https://web.example.com",
        "clerk": {
          "jwtKey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----",
          "userId": "user_..."
        }
      }
    }
  }
}
```

An incomplete `webApp` stops the server from starting.

## Deploying it

1. In Clerk, create an application and turn sign-ups off. Copy its publishable key and its PEM public key (API keys, then JWT public key).
2. In Vercel, import this repository with `apps/web` as the root directory. `vercel.json` has the rest. Set `VITE_API_URL` to the server's `publicUrl` and `VITE_CLERK_PUBLISHABLE_KEY` to the publishable key. Both end up in the page, so neither is a secret.
3. Add `webApp` to the machine config, then run `remote-agent restart`. For `userId`, create your user in Clerk and copy its ID. The page also shows it to an account that isn't allowed.
4. The server's public address must reach `/api/issues/*`. `remote-agent tunnel` already does that. If you only expose the webhook path, add this one. An access proxy in front of it would block the browser.

Vercel's preview addresses can't use the server, because only `origin` is allowed.

To run it locally, copy `apps/web/.env.example` to `apps/web/.env.local`, fill it in, and run `bun run web:dev`. The server's `origin` must then be `http://localhost:3200`.
