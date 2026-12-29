# delta-acp

Lets any ACP client (acpx, Zed) run its agent as a [Delta](https://delta.dev) thread. It speaks ACP on
stdin/stdout and runs the Delta CLI. It doesn't use the Remote Agent server.

```sh
bun apps/delta-acp/main.ts [--delta-cli PATH] [--state-dir DIR] [--model provider/model] [--organization ORG_ID]
```

| Flag | Environment | Default |
| -- | -- | -- |
| `--delta-cli` | `DELTA_CLI` | `/Applications/Delta.app/Contents/MacOS/delta` |
| `--state-dir` | `DELTA_ACP_STATE_DIR` | `~/.local/state/delta-acp` |
| `--model` | `DELTA_ACP_MODEL` | Delta's own default |
| `--organization` | `DELTA_ACP_ORGANIZATION` | the one selected in Delta |

Remote Agent runs it as the `delta` provider: add `"delta": {}` to `providers` in its config. It sets the state
folder to `<install root>/delta-acp` and reads each session's `threadId` from there, so don't pass `--state-dir`
in `providers.delta.command`.

## Two threads for each session

Delta only accepts a message from a thread whose agent is in the middle of a turn; it can't send one as a
person yet. So each session also has a **sender thread**, "delta-acp message sender". delta-acp records a
short turn in it around each send. Delta requires a recorded thread to be uploaded, so the sender is uploaded
as private. It's archived, which doesn't stop it from sending. It holds only those turn markers, never messages. Deleting it breaks sending in that session.

In the session's thread our messages appear as agent messages from the sender. That is also how to tell them
from messages typed in the Delta app: in `delta thread watch`, ours are `cross_agent_message` items whose text
has `sender_id="<senderThreadId>"`.

If the thread is in the middle of a turn, a prompt waits for it to end. Delta would accept the message and answer it
within that turn, but then the turn's other output would look like the answer, and cancelling would stop it.

## Adopting a thread

```sh
bun apps/delta-acp/main.ts --adopt THREAD_ID --cwd DIR [--delta-cli PATH] [--state-dir DIR]
```

Makes a session for a thread that already exists and prints `{"sessionId", "threadId"}`, or `{"error": {"code", "message"}}`.
It only reads the thread: no message is sent, and its worktrees are left as they are. Use `session/resume` with the
`sessionId` to talk to it. Someone else is using the thread too, so resuming doesn't send what's already there.

## State

`<state-dir>/<ACP session ID>.json` has `threadId`, `senderThreadId`, `sentItemIds` (the watch item IDs of our
messages) and `delivered`, which is how much of each item the client has. Delta can't resume a watch from a
position, it replays the thread each time, so `delivered` is what stops repeats. `sentBefore` is how many
of our messages there were before the last one, or null while it hasn't been sent.

- `session/resume` sends only what the client hasn't had, or nothing for an adopted thread. A new `cwd` moves the session.
- `session/load` replays the whole conversation, as ACP requires.
- A prompt of just `/reattach` sends nothing to Delta. It returns the whole answer to our last message,
  waiting if Delta is still working on it. It fails if `sentBefore` shows that message never got there.
- Under Remote Agent (`REMOTE_AGENT_SESSION_ID` is set), resuming a session that was cut off mid-turn sends
  nothing, because Remote Agent asks for the answer with `/reattach`.

## Files

- **Beside an `env.json`:** runs the folder's own `bun run workspace:mount`, then attaches the `repos` listed there.
- **Any other git checkout:** attaches the Delta worktree linked to it, or a new one made from `HEAD`. A new one
  is Delta's own copy: it doesn't have uncommitted changes, and the agent's edits stay in Delta.
- **Not a git checkout:** the thread has no files.

`delta worktree mount` is never run directly, because it can silently delete edits.

## Not supported

- MCP servers from the client, and images. Delta has no way to receive them.
- Permission questions: answer them in Delta.
- Telling a failed turn from a finished one. Delta only reports that the thread is idle, so both are `end_turn`.
