# Agent host prototype (RA-40)

Throwaway. `host.ts` runs agents through acpx 0.13.2, `server.ts` saves their events, and they talk over a Unix socket (`protocol.ts`).

**Go for RA-46, with one condition:** run `real codex` and pass it before the host ships. Codex on the test machine needs signing in again (its saved sign-in can't be refreshed), so no Codex turn has run. Step 1 of RA-46, separating the two jobs in one process, doesn't depend on this.

## Results

"Lost" and "repeated" compare every event the server saved with every event the host wrote.

| Test | Agent | Runs | Lost | Repeated | Result |
| -- | -- | -- | -- | -- | -- |
| `kill -9` mid-turn, back after 30 s | Claude | 1 | 0 | 0 | turn finished |
| | fake | 5 | 0 | 0 | about 1,000 events written while away, each run |
| `kill -9` mid-turn, back after 3 s / 0.2 s | Claude / fake | 4 / 60 | 0 | 0 | all finished |
| Killed after saving, before confirming | Claude / fake | 5 / 60 | 0 | 0 | |
| Killed before saving | fake | 60 | 0 | 0 | |
| Killed right after sending `startTurn`, then resent | Claude / fake | 5 / 60 | 0 | 0 | prompt ran once every time |
| Killed before sending, or after the reply | fake | 60 + 60 | 0 | 0 | prompt ran once every time |

Two deliberately broken servers check the comparison itself: confirming before saving lost 5 events in 5 kills, and saving the number outside the transaction repeated 5 in 5.

**Can a permission question wait longer than 60 seconds?** Yes. Claude waited 90 s and the fake agent 75 s, with the server killed and restarted meanwhile. The answer arrived and the turn finished. The limit is only in our interceptor. Input questions (75 s, fake agent) work the same way, and `cancel` closes an open question.

**Does the agent block with no reader?** No. 20,000 events of 1 KB took the agent 2.8 s with a reader, 4.3 s with none, and 3.6 s with a connected reader that never read. Host memory peaked at 179, 178 and 149 MB. A 61 s turn with no reader stayed at 82 MB.

**Does `kickstart -k` leave the detached host alone?** Yes, 5 of 5 mid-turn, with 0 of 2,202 events lost. The host also outlived `bootout`. A child in the server's own process group died every time, so `detached: true` is what saves it.

## Message format for RA-46

One JSON object per line. Every request has a `requestId` and is resent until it gets a `reply`.

| Server to host | Notes |
| -- | -- |
| `hello {protocols}` | First message |
| `ensureSession {requestId, sessionId, agent, cwd, mode?, model?}` | Missing from RA-40's list, but `startTurn` needs it |
| `startTurn {requestId, sessionId, prompt}` | Replies as soon as the turn is saved. `requestId` becomes the `turnId` |
| `answer {requestId, questionId, answer}` | |
| `cancel {requestId, sessionId}` | |
| `eventsAfter {number}` | Replays, then streams |
| `confirm {number}` | Deletes up to that number. Send it only after the save commits |

| Host to server | Notes |
| -- | -- |
| `hello {protocol, hostId, lastNumber, confirmedNumber, runningTurns, openQuestions}` | |
| `reply {requestId, repeated, result?, error?}` | A repeat gets the first result. Error codes: `requestConflict`, `sessionUnknown`, `sessionBusy`, `questionClosed`, `failed` |
| `event {number, sessionId, turnId, at, event}` | Kinds: `turnStarted`, `update`, `question`, `questionClosed`, `turnFinished` |
| `error {code, message}` | `eventsGone`, `numberAhead`, `protocol` |

- The host saves the request and the turn together before the agent sees the prompt, and each event together with the state it changes.
- The server keeps its last number per `hostId`. Event numbers need `AUTOINCREMENT`, or SQLite reuses them once confirmed events are deleted.
- Refusals such as `sessionBusy` aren't saved, so the same request can succeed later.

## Surprises

- **Waiting forever is a choice.** Today, a question the interceptor doesn't answer within 60 s is approved. If the host held every question, unattended sessions would hang. RA-46 should hold only questions meant for a person.
- **Socket paths have a 104 byte limit on macOS.** `~/Library/Application Support/remote-agent/hosts/<uuid>/host.sock` is 108 on the test machine. Use short host IDs, or bind relative to the folder as here.
- **launchd's `ThrottleInterval` of 10** made each restart take 8 to 9 s, because the server had been up for under 10 s.
- **Killing the host kills its agent.** After `kill -9` on the host mid-turn, all 6 Claude processes were gone within 1 s, including the running command. The next host reports the turn as `interrupted`.
- **Set `busy_timeout` before `journal_mode = WAL`.** The other way round, a server started right after `kill -9` sometimes exited with "database is locked".
- **Agents inherit the host's whole environment,** API keys included, so start it with a clean one.

## Not tested

Any Codex turn. Questions open for longer than 90 s. Input questions from a real agent. Power loss. Two sessions on one host. Real turns longer than about 45 s. The Claude and no-reader runs came before the `busy_timeout` fix, which doesn't change how events are handled.

## Running it

`RA40_STATE=<empty folder> bun prototypes/agent-host/run-tests.ts <test>`, after `bun install`. Tests: `fake-30s`, `fake-kills`, `fake-no-reader`, `fake-questions`, `launchd`, `real claude`, `real codex` (set `RA40_CODEX_MODEL` for a cheaper model). `launchd` loads and removes `dev.artifact-proxy.ra40-test`.
