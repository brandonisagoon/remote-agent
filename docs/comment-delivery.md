# Comment delivery

Ordinary comments are conversation input. An @mention does not grant authority
or create a separate delivery path. It can only start a thread, where the
repository [asks for that](#mentions). Registered threads and managed source/child
issues retain their existing owner. A new, unowned thread enters the semantic
router only when a configured comment workflow permits it. No eligible owner or
an ambiguous owner produces an in-thread explanation rather than a new task.

## Policy and mechanisms

Machine config owns connections, credentials and author/repository subscriptions.
The repository's committed `.remote-agent.config.json` (or its configured external
tooling revision) binds events to delivery and chooses reaction presentation:

```json
{
  "workflows": {
    "comments": { "on": "comment.created", "deliver": "queue-session" },
    "steer": {
      "on": "comment.reaction",
      "when": [{ "reaction.emoji": ["compass"] }],
      "deliver": "steer-session"
    }
  },
  "conversationReactions": {
    "queued": "hourglass_flowing_sand",
    "processing": "eyes",
    "replied": "speech_balloon",
    "attention": "warning",
    "failed": "x"
  }
}
```

These deliveries carry the original input; they do not compose a new skill or
start a session. Issue workflows retain their skill and
`start-session`/`message-session` contract. Comment workflows reuse the same
condition matcher and existing comment dispatcher/shared inbox. Steering requires
an explicit reaction condition and the configured owner acting on their own
comment. Unicode and the listed standard shortcodes are interchangeable.

A comment workflow's `when` can use `comment.action` (`create` or `update`),
`comment.authorId`, `issue.identifier` and `issue.hasSession`. With
`"issue.hasSession": ["true"]`, comments on issues that no open session works on
are ignored without an explanation. If one session works on the issue, a comment
goes straight to it; the semantic router only picks between several.

Comments that were posted through an OAuth app, such as Linear's MCP, aren't
delivered by a comment workflow or a registered thread. Agents post that way as
their user, so they would be sent their own comments.

A repository whose own tooling posts comments as a user lists how those start in
`toolingComments`. They aren't delivered either.

No comment workflow or reaction mapping is added to an existing repository by
default. Existing managed-owner and registered-thread continuations remain
available. Existing issue workflows are unchanged. Comments by the
connection's own apps (`agentUserId`) are never delivered, which prevents loops.

Remote Agent owns validated routing, durable origin/turn correlation, queueing,
deduplication, reply receipts and lifecycle projection. Integration adapters own
Linear reads/writes; the generic runtime does not interpret emoji. ACP transports
execution and lifecycle identity. The desktop edits these schema fields using
the existing explicit save/revert draft.

## Mentions

Two kinds of workflow start an agent when one of the connection's Linear apps is
mentioned:

```json
{
  "workflows": {
    "code-intelligence": {
      "on": "comment.created",
      "when": [{ "comment.action": ["create"], "comment.mentions": ["code-intelligence"] }],
      "deliver": "start-thread"
    },
    "code-execution": {
      "on": "comment.created",
      "when": [{ "comment.action": ["create"], "comment.mentions": ["code-execution"] }],
      "deliver": "start-issue"
    }
  }
}
```

`start-thread` starts a Delta thread for an issue that no open session works on.
The issue isn't set up for this: the thread gets its own copy of the checkout's
commit, and is told the `threadPrompt` that `issues.status` printed
([web app](web-app.md#the-repositorys-commands)).

`start-issue` has the issue built. It does the same as starting the agent in the
web app: it sets the issue up and gives it a new thread, which takes over the
issue's comments. An earlier thread stays in Delta. If an agent has already
started building the issue, that one gets the comment instead.

Either way the comment is delivered to the agent like any other, so the answer
is a reply to the comment. If the agent can't be started, the reply says why.
Later comments on the issue go to the thread if a `queue-session` workflow takes
them.

### The apps

A name in Linear belongs to one app. The connection's own app is called
`agentHandle`, and `agents` has the others:

```json
{
  "apiKey": { "type": "app", "clientId": "...", "clientSecret": "..." },
  "agentUserId": "...",
  "agentHandle": "code-intelligence",
  "agents": {
    "code-execution": {
      "apiKey": { "type": "app", "clientId": "...", "clientSecret": "..." },
      "agentUserId": "..."
    }
  }
}
```

A mention is recognized by the app's user ID. The names here are only for
`comment.mentions`, and don't have to match Linear's. `agentUserId` is the
`viewer` ID that the app's own token gives. The other apps need no webhook, and
client credentials turned on. Linear offers an app in its mention menu once it
has a token with the `app:mentionable` scope, which the server asks for.

The app that `start-issue` is for posts everything about issues that are being
built. The connection's own app posts the rest, reads Linear and sets reactions.

## Reactions

- ⏳ means durably queued for the owning primary.
- 👀 appears only after prompt submission starts (or confirmed native steering).
- 💬 means the conversational answer was confirmed published in its original
  thread. Completing a turn does not imply a reply or task completion.
- ⚠️ means routing, an uncertain result or delivery needs attention.
- ❌ means a confirmed handling/delivery failure.

Queue and active reactions are removed as their state ends. Reply receipts can
coexist with an active marker when an explicit reply precedes turn completion.
Only the configured automation identity's managed reactions are removed; human
reactions, including the owner's steering request, are preserved. A projection
failure stays pending and is retried independently of agent execution.

## Reply provenance

`RuntimeSourceMessage` records immutable integration/connection/resource/comment
identity and the root thread, plus the selected primary and execution request.
`RuntimeInstruction` references it. Turn binding occurs in the durable claim
before the provider can execute tools; a metadata journal preserves old attempt
identity so a late result cannot fall through to another conversation.

The prompt supplies an opaque `sourceMessageId`. `read_reply_context` returns
the original parent Markdown (including evidence references). `reply_to_source`
requires that ID, a stable request key and answer content. The server verifies
the source ID against its current executing turn; stale tools cannot silently
reply to a newer comment. Agents never choose an arbitrary destination issue or
thread. Child ownership is revalidated before publication.

A durable reply UUID reconciles a lost Linear response. The automatic reply uses
the same outbox and preserves a pending or published explicit answer regardless
of differences in final prose. `publish_issue_update` remains a separate,
intentional task progress/review update. Workflow turns without a comment origin
retain their existing checkpoint behavior.

## Retained comments and operator recovery

An unrouted source is retained with its original body, origin and failure reply.
Linking an owner later or replaying an unchanged webhook does not automatically
execute it. Use the authenticated operator API to inspect and resolve that gap:

- `GET /api/source-messages` lists the local machine's retained messages, defaulting
  to `state=unrouted`. Optional `connectionId`, `repositoryId` and
  `resourceIdentifier` filters select the source. `limit` (1–100) and
  `afterSequence` paginate deterministically; follow `nextAfterSequence`.
- `GET /api/source-messages/:sourceId` returns the immutable body/origin, current
  issue-linked managed owners, publication provenance and recovery history.
  URL-encode the opaque source ID. A native Codex chat reference is never a
  managed-session registration; `nativeCodexChatTransport` is `unsupported`.
- `POST /api/source-messages/:sourceId/external-disposition` records an operator's
  attestation that a native chat handled, was assigned, or merely reported the
  message, or that it still `needs-action`. Supply `requestKey`,
  `expectedUpdatedAt`, `reason`, `owner: { kind: "native-codex-chat", threadId,
  hostId }`, `outcome` (`handled`, `assigned`, `informational`, `needs-action`)
  and nonempty `evidence` references. This appends an audit receipt and leaves
  the source `unrouted` with no managed session or execution request. It does
  not contact or verify that chat and is never proof of server delivery.
- `POST /api/source-messages/:sourceId/retry` requires `requestKey`,
  `expectedUpdatedAt`, `reason`, an explicit `authorityRef` and `sessionId`.
  The operator must establish that replay is authorized and still needed.
  Only a unique eligible existing primary linked to that exact issue is
  supported. Current subscription, source content/revision, task and thread
  ownership are checked again; ambiguous, stale, closed or mismatched owners
  are rejected. Parent-owned child recovery is not supported by this endpoint.
  An existing instruction, including an uncertain one, cannot be replayed
  through it; inspect and resolve that instruction through the existing task
  supervisor instead. A recorded external outcome other than `needs-action`
  also prevents retry.

Retry atomically archives the original failure reply's UUID/body/publication
receipt, creates a fresh answer outbox, and queues one instruction through the
existing inbox. Its canonical revision also owns reaction presentation until
new input arrives; a delayed obsolete edit cannot mask the recovered queue or
reply. A late acknowledgement for the old failure can only confirm the
archived receipt. HTTP 202 means accepted durably, not actively processing or
replied. Busy/paused tasks retain the queue and the owner's pause. A repeated
identical request key returns its receipt; different content under that key is
rejected. Re-inspect after a 409 conflict. No bulk retry or replacement primary
is created, and existing task tooling pins are preserved.

Only scoped server-held publication UUIDs identify known agent output (issue
updates, questions, source replies or control notices). Such output cannot be
retried as a human command through recovery. Connector-authored native chat
reports may use the same Linear account as a human and have no server receipt;
their origin remains unverified. Neither prose nor author name establishes
agent origin or human authority. Record external handling from actual evidence;
do not automatically suppress or replay those comments.

These endpoints use the existing operator boundary: network bearer authentication
or the private local control socket. They add no native Codex transport and make
no comment/reaction publication for an external disposition. The additive
`20261030063000_source_message_recovery` migration creates only the resolution
receipt table; it does not modify retained comments or existing sessions.

## Steering capability

The owner's configured control reaction requests steering; it is not a receipt
that steering happened. `RuntimeMessageControl` survives out-of-order webhooks
and atomically promotes the same queued instruction through the optional native
runtime capability. Successful promotion prevents a later duplicate queued turn.
The control records the canonical comment revision at ingress; delayed edit
webhooks and retries cannot substitute another revision's instruction.
Idle races use the original normal instruction; already-handled input is not
injected again. Interrupted sends become unknown and are never blindly replayed.

Installed acpx 0.13.2 exposes `mode: steer` but its runtime manager does not
implement native active-turn steering. This adapter therefore reports
unsupported, preserves the queued instruction and posts a separate explanation
in its source thread. It does not cancel the active turn, launch another writer
or pretend a serialized follow-up was a native steer. Enabling actual steering
requires a verified upstream/runtime capability and live acceptance.

Release preparation rechecked upstream acpx v0.21.1: its
[prompting contract](https://github.com/openclaw/acpx/blob/v0.21.1/docs/prompting.md#steer-turns)
still queues steer turns. The
[native-extension proposal](https://github.com/openclaw/acpx/issues/836)
remains open. An adapter advertising a steering extension alone is insufficient:
the transport must target the existing turn and reject an idle race without
starting detached work. Until that public runtime contract exists, upgrading
acpx does not provide a supported native-steering remedy. Queued comments and
pending controls also remain subject to the task owner's pause.

## Rollout

Apply the additive Prisma migration before starting the updated server. Generate
the config schemas and explicitly commit any desired repository policy changes;
do not alter running tasks' historical tooling pins. A server restart is needed.
Existing worktrees, session identities and transcripts remain intact. Source
tests/builds and a deployed live Linear/native-runtime acceptance run are separate
verification stages.

For the deployment coordinator:

1. Integrate this publisher after the existing Remote Agent cleanup/recovery
   release. Use the supported updater's stopped-service migration and database
   snapshot/rollback flow. The migration `20261029190000_comment_delivery` adds
   two nullable instruction columns and the source-message/control tables; it
   does not rewrite existing tasks or sessions.
2. Deploy and verify the server before selecting policy containing the new
   comment event/delivery values. Older server schemas cannot read those values.
3. In the owning repository or committed external tooling policy, add the
   `comments`/`steer` workflows and reaction mapping shown above. Unconfigured
   repositories receive no reaction mapping automatically. Select the reviewed
   policy revision through the existing configuration mechanism and coordinate
   its server restart. Preserve historical task/tooling pins.
4. Verify real signed ingress and same-thread publication on the deployed host,
   including a second comment waiting behind active work and an owner pause.
   Confirm the deployed revision, additive migration, session identity and
   outbox receipts. The isolated real-Linear/Claude test establishes the ordinary
   path but does not replace deployed ingress/restart acceptance.
5. Verify that the configured steering request explains the unsupported
   capability and preserves the original queue. Keep native steering acceptance
   unresolved until it actually reaches the target turn through a supported
   capability; a queued follow-up is not that evidence.

## Informational native reports already in the inbox

A native coordinator can publish through the owner's connected Linear account.
That account identity does not prove whether a comment is a human instruction or
an agent report. The existing operator `external-disposition` endpoint now has a
strict `queuedReport` mode for an owner-attested informational publication that
has **never started**. It requires the owner's bearer credential even on the
private control socket; session IPC alone cannot assert native authorship.

Inspect `/api/source-messages/:sourceId`. Its `queuedReport.binding` gives the
exact source sequence, original task/primary/pin digest and instruction
generation/text digest. Add that binding to the existing external-disposition
request with `version: 1`, the current `expectedUpdatedAt`, an `informational`
outcome, and the native chat/host identity. Supply `publication` with the exact
Linear connection, issue, comment, thread, author, body SHA-256 and provider
creation/update timestamps. Supply `nativeReceipt` with the original
`linear.save_comment` tool-call ID, native turn ID, saved receipt reference and
SHA-256. This is an explicit authenticated owner attestation about that receipt;
the server does not claim it ran or independently authenticated the native chat.
No path in this request is executed or opened as code.

The server independently rereads the current Linear publication, then rechecks
the source, instruction and original unpaused owner inside the transaction.
Preparing, dispatching, unknown, retried, steered or previously executed messages
are ineligible. Changed content/version, ownership, tooling pin, source revisions
or any existing execution/control evidence refuse the write. The original source
body, instruction text, reply fields and all historical records remain. One
`record-native-report` resolution records the attestation; only that never-started
instruction becomes `acknowledged` and its source becomes `handled`, with explicit
"External informational report; no managed execution" detail. No lifecycle event,
execution request, reply or task completion is fabricated. The same request key
and exact payload recover a lost response without another disposition.

Unchanged ingress preserves that exact disposition. Later canonical provider
versions remain human input, including an edit that returns to the original body;
those versions receive distinct deterministic IDs without rewriting historical
source IDs. Author identity, report-like prose and matching body text alone never
suppress a new comment.

For native coordinators: preserve the actual sent-message receipt as part of
reporting, and attach its exact native origin automatically when using this
recovery mode. Do not ask the human to repeat a standing authorization, manufacture
a receipt, or use generic cancellation/acknowledgment to bypass a held queue. Stop
if the report has already started or its identity no longer matches.

This compatibility path repairs an already-queued report. Posting through an
arbitrary connector and registering its origin after the response still has a
race: a fast webhook may already start it. Use the native report publisher below
for future informational reports. DRA-164 still requires deployment and live
acceptance; local verification does not establish those results.

Disposable verification covers the original blocked-cleanup ordering, unchanged
original acceptance/marker bytes, unrelated-owner progress, real human edits,
concurrent/lost-response replay, pause/ownership/publication races and HTTP
cancellation before a late provider observation. No original task was changed by
these tests.

### Native receipt timestamps and author edits

Linear's primary GraphQL `Comment` schema defines `editedAt` as the last author
edit, or `null` when the comment has never been edited. `updatedAt` is the entity
update timestamp and can advance without an author edit. The original DRA-98
publication demonstrated that distinction: its current body/author/thread/creation
matched the native receipt, `updatedAt` advanced, and the provider returned
`editedAt: null`. Only scoped read-only GraphQL inspection established this; no
live disposition was performed during implementation.

New dispositions preserve the supplied native receipt and attestation unchanged.
They save a separate `providerGeneration` observation after two identical
canonical reads. A later update timestamp is compatible with the original
publication only when the provider explicitly proves it has never been edited;
missing/invalid edit information, a regressed timestamp, changed identity/content
or a changing observation refuses the disposition. This does not waive the
original never-started queue, owner, pause, request and transaction checks.

Ingress for these observations uses the author-edit timestamp for deterministic
revision IDs. Metadata updates alone cannot generate owner work; actual later
edits, including A→B→A and a later same-body edit, remain distinct owner inputs.
A changed body under the same edit fact is refused. Historical resolutions that
lack this observation retain their original exact update-timestamp contract and
are not rewritten or silently upgraded. This change adds no wire request field,
new approval, provider mutation or execution authority.

## Publishing native reports before ingress

An authorized native coordinator should use the existing server publisher for
informational reports about an original task. It should perform these steps
automatically as part of reporting, using the configured owner request transport;
no additional human consent or manual provenance registration is required:

1. Owner-authenticated `GET /api/tasks/:taskId/native-reports` returns the exact
   current original owner digest and publication instructions.
2. `POST` to the same path with `{ requestKey, body, ownershipDigest, owner:
   { kind: "native-codex-chat", threadId, hostId, turnId } }`. Keep a stable key for
   this report. The body is informational; the endpoint has no state, evidence
   upload, source instruction, or task completion option.
3. Save the returned comment ID with the native turn's receipt. On an uncertain
   result, retry the exact request. Do not also call a separate comment connector
   or create another request key for the same report.

This reserves the existing `RuntimeIssueUpdate` UUID and an immutable native
origin in one transaction, then calls the existing issue-update publisher. The
same UUID is the provider comment ID. Current task, original primary, source,
tooling pin, pause and request lifetime are checked around provider observations
and immediately before publication. Session IPC alone cannot use this endpoint;
it always requires the configured owner credential. Native thread/turn identifiers
describe the caller's attested origin, not a fabricated ACP execution.
The generic managed issue-update route cannot replay a reserved native outbox;
the publisher requires the native wrapper's internal receipt-bound authority.

An exact signed create webhook for that reserved UUID/body is informational even
if it arrives before publication acknowledgment. A different comment with the
same body has no such origin. Later edits require the signed subscribed actor,
canonical provider content and exact creation/update timestamps; the creator can
remain the app account while a human edits it. These edits receive distinct
generation IDs, including A→B→A, and remain normal owner input. Out-of-order
delivery of an edit before the initial create preserves the edit. Ordinary
comment subscription routing remains unchanged. Linear documents the signed
event actor separately from the entity's creator in its
[webhook payload](https://linear.app/developers/webhooks).

Disposable tests deliver the real publisher's webhook before its create call
returns, simulate response loss/restart and simultaneous retries, exercise the
actual authenticated HTTP and signed webhook routes, and check pin/pause/source,
origin and cancellation refusal. No live report was posted by verification.

The proactive publisher uses the same author-edit classifier for new initial
witnesses. An exact canonical, never-edited publication creates a versioned
`native-report-created` witness; its UUID/outbox origin remains unchanged. The
existing ingress transaction compares the prior witness's exact sequence and raw
value, including its absence, before it can save the observation or owner input.
Metadata-only updates retain that witness and do not enqueue work.

When a human edit arrives before the original create webhook, the edit is still
normal owner input. A delayed signed create matching the reserved publication is
informational but does not manufacture a never-edited witness from the edited
comment. Subsequent metadata changes deduplicate against that edit's timestamp.
Old raw initial witnesses retain their original timestamp behavior, without an
implicit migration. Missing canonical edit evidence holds the webhook for retry;
it cannot establish an unedited publication.


## Task progress identities

Managed `publish_issue_update` accepts optional `publication` metadata; older
receipts retain their original keys and payloads. New primaries obtain valid
subjects/codes/versions and blocker occurrences from `inspect_task` and tool
results. Milestone/review-handoff subjects are completed instructions/operations,
accepted completion events or registered evidence hashes. Blocker/recovery
subjects are owned instructions, operations, questions, result events, exhausted
projections or primary execution. A claimed subject is verified against the
original primary, task, repository/host and recorded delegate ancestry.

A task/source-scoped cursor records each blocker entry and observed resolution.
No body hash, turn request, retry count or updatedAt defines an occurrence.
Resolved lifecycle events between failures survive catch-up after restart.
An immutable journal records each boundary; recovery names its original episode.
Explicit and fallback reports atomically reserve the same RuntimeIssueUpdate,
freeze its canonical payload and prepared-evidence cache, and reuse its comment
UUID. Original request aliases require the original payload. A conflicting state
or evidence claim cannot replace the first report. Missing current facts never
manufacture a recovery.

Completed turns and routine delegate failures remain internal. Concrete primary
failures and task stalls use the same publisher, and pending outboxes continue
even after the underlying failure resolves. Owner questions, bound replies,
source-message acknowledgments and native reports keep their separate identities.

Upgrade reconciliation preserves old confirmed/suppressed checkpoint cursors,
checks existing direct UUIDs, validates exact retained-mirror thread children,
and adopts the literal durable subject fields of pending old stall receipts.
Ambiguous/incomplete provider history remains unconfirmed; it does not authorize
a duplicate comment. All original lifecycle and publication history remains.
Rollback rehearsal must include pending typed publication receipts, aliases and
prepared evidence; a pre-feature strict input parser is not a compatible reader.
