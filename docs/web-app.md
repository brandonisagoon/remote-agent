# Web app

`apps/web` opens a repository's issue from any device. `/open?repository=<id>&issue=<ID>` is a command bar with these options:

- **Start Background Task** gives the issue to an agent, in a Delta thread, without opening an app.
- **Open in Delta** and **Open in Zed** (or the connection's other `editors`) open it there, with the same prompt, and wait for you to start it.
- **Open Local Preview** opens the issue's app in a new tab, signed in.

They all take the same path: the server runs the repository's `open` command unless the issue is already set up, then does what was chosen. The repository decides what setting up means and what an agent is told. The server owns the agent: it makes the Delta thread, links it to the issue as its session, and sends the prompt. An issue has one thread, and gets the prompt once. After an agent has started, opening the issue shows its work. Once there's a thread, comments on the issue go to it, if the repository has a workflow for that.

No link opens a project in Zed and also writes a prompt, and Zed drops a prompt that arrives while it's still connecting. So after Open in Zed, the bar offers **Add Prompt in Zed**.

The Delta options need `"delta": {}` in the machine config's `providers`, and a connection that has the repository.

### The agent in Delta

By default the thread has Delta's own agent, and Open in Delta leaves the prompt in it as an unsent message. For another agent, such as Claude Code, make a **template thread**:

1. In Delta on the server's computer, make a thread without a project. Choose the agent and this computer as its runner, send it a message, and check that it answers. You can archive it.
2. Add its ID, and the email you sign in to Delta with, to the machine config, then run `remote-agent restart`:

```json
{ "providers": { "delta": { "template": { "thread": "ksQQ...", "email": "you@example.com" } } } }
```

Delta can't be told which agent or runner a new thread gets, but a thread started from another one gets both from it. That only works while the other one's agent is busy, so the server first has the template run a short command. The new agent is told the prompt and to wait. Open in Delta leaves it waiting, and Start Background Task tells it to go. The email is only used to upload the thread to your account, so that its link opens on your other computers.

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

- **`status`** changes nothing and has 30 seconds. Its last line is `{"title", "status", "url", "closed", "workspace"}`. `workspace` is null until `open` has made everything, then `{"path", "branch", "prompt"}`: the checkout to work in, the branch it's on, and what an agent is told to start with. `threadPrompt` is optional: what an agent is told that starts [because it was mentioned](comment-delivery.md#mentions), without a workspace.
- **`open`** makes whatever the issue needs, and must be safe to run again. It starts no agent and opens no app. It prints `{"step", "message"}` as it goes. The last step is `done`, or `error` with the reason as its message. A step named `issue` isn't shown. It's stopped after 30 minutes.
- **`app`** is optional and has 5 minutes. Its last line is `{"url"}`, a link that opens the issue's app signed in, once.

An opening goes on while the server restarts or updates, and its state is in the `IssueOpening` table. Openings need `ps`, so they work on macOS and Linux only.

## API

- `GET /api/issues/:repositoryId/:issue`: `{ issue, opening, worktree, apps, canStartAgent, agentStarted, hasPreview }`. `issue.state` is `closed`, `new`, `running`, `failed` or `ready`. `opening` is the last run with its action, steps and error, or null. `worktree` is the branch it's worked on, or null until it's set up. Each of `apps` has a `url`, or the `action` to ask for while it's null.
- `POST` to the same path with `{"action"}` answers 202. `set_up` only sets it up, `create_thread` also makes the Delta thread, and `start_agent` also sends the prompt. Repeating it is safe, and it finishes without the page.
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
