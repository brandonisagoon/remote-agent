# Track work and PRs separately

The work graph can describe which useful issues share a delivery and who still needs the task environment. Ordinary implementation steps remain checklist items in the source plan. The existing primary owns this metadata; recording it does not create another task/session, approve a merge, provision resources or remove any.

`read_work_graph` retains its direct-child graph and adds `mapping` (null for an unclassified legacy task) and `unmappedIssueIds`. The additive `record_work_map` session tool calls `PUT /api/sessions/:sessionId/work-graph` with:

- `version: 1`, an immutable `requestKey`, and `expectedRevision` from the current mapping (0 for the first).
- `units`: exact source/direct-child issue IDs, `kind` (`outcome`, `deliverable`, `work-item`), acceptance description and delivery IDs. The source must be included. Several work items reference the same delivery.
- `deliveries`: unique ID, scope, boundary (`pr`, `review`, `merge`, `deployed`), and `dependsOn`. Optional `proposed` records repository, branch and base branch; optional `pullRequest` records repository, number and exact head. These are references, not proof. `stackedOn` requires an explicit same-repository base/dependency. Duplicate PR identities, missing dependencies, cycles and conflicting stack bases refuse.
- `remainingConsumers`: exact source/direct-child IDs and the reason they still need the shared environment. Only actual current use belongs here; statuses and child counts never imply use.

The existing metadata journal stores each mapping with the original task/primary/worktree/pin/source identity. Writes recheck membership and use a transactional revision compare-and-swap. An identical request replays its original snapshot without replacing a newer revision. Changed payloads under the same key, pause, changed primary/pin, ended source ownership or stale revisions refuse. No earlier approval or delivery receipt is rewritten.

The graph joins references to existing completion observations. It does not run a second GitHub observer. Every fact includes its observation source/revision/time. Proposed/unmatched PRs stay unobserved; a failed verification, replaced contract or changed exact head/base cannot satisfy mapped shipping. An accepted merge does not establish review approval or deployment. `deployed` remains unobserved because these receipts do not prove deployment. This projection carries `authority: "none"`; it cannot authorize effects or replace existing completion checks.

Work items can finish against their own evidence while a shared PR remains open. Mapped deliverables/outcomes also require their observed delivery boundaries and dependencies before completed issue updates. Existing unmapped child behavior remains unchanged. Provider graph changes remain visible as stale/unmapped issue IDs rather than inferred mappings.

A remaining consumer is a record for whoever removes the environment. The server shows it in `read_work_graph` and does not act on it. Completing a child does not remove it; only a new mapping revision does.

## Validation

Disposable SQLite and route tests cover shared work items, stable request replay, preserved revisions, pause/pin/reparenting refusal, cycles and stack conflicts, observed versus proposed progress and untouched task/session/resource state. Provider observations in these tests are fixtures.
