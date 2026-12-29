import { useHost } from "@renderer/lib/host-context.tsx";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";

import type { RepoConfig, ServiceFile } from "../../../../../../lib/config.ts";
import type { RepoConfigDraft } from "@renderer/lib/config-context.tsx";
import { F7Icon } from "@renderer/components/f7-icon.tsx";
import { Button } from "@renderer/components/ui/button.tsx";
import { Checkbox } from "@renderer/components/ui/checkbox.tsx";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@renderer/components/ui/dialog.tsx";
import { Input } from "@renderer/components/ui/input.tsx";
import { Label } from "@renderer/components/ui/label.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@renderer/components/ui/select.tsx";
import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@renderer/components/ui/table.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "@renderer/components/ui/tooltip.tsx";
import { skillsQueryOptions } from "@renderer/lib/queries/skills.ts";
import { randomHex } from "@renderer/lib/random.ts";

type Workflow = RepoConfig["workflows"][string];

const EVENT_LABELS: Record<Workflow["on"], string> = {
  "issue.state-changed": "Issue enters state",
  "issue.reaction": "Issue reaction",
  "comment.created": "Comment posted or edited",
  "comment.reaction": "Comment reaction",
};

/** The condition field each event type filters on. Richer conditions stay
    JSON-editable; the UI covers the common single-field case. */
const EVENT_CONDITION_FIELD: Record<Workflow["on"], string> = {
  "issue.state-changed": "issue.state",
  "issue.reaction": "reaction.emoji",
  "comment.created": "comment.action",
  "comment.reaction": "reaction.emoji",
};

function conditionSummary(workflow: Workflow): string {
  if (!workflow.when || workflow.when.length === 0) return "always";
  const field = EVENT_CONDITION_FIELD[workflow.on];
  const values = workflow.when.flatMap((condition) => condition[field] ?? []);
  return values.length > 0 ? values.join(", ") : "custom conditions";
}

export function WorkflowsSection({ value, root, repo }: { value: ServiceFile; root: string; repo: RepoConfigDraft }) {
  const [editing, setEditing] = useState<string | null>(null);
  const workflows = repo.config?.workflows ?? {};
  return (
    <>
      <div className="bg-background -mx-4 rounded-lg border">
        <Table className="table-fixed">
          <TableBody>
            {Object.entries(workflows).map(([workflowId, workflow]) => (
              <TableRow key={workflowId} className="h-14">
                <TableCell className="pl-4">
                  <div>{workflowId}</div>
                  <div className="text-muted-foreground truncate text-xs">
                    {EVENT_LABELS[workflow.on]}: {conditionSummary(workflow)}
                  </div>
                </TableCell>
                <TableCell>
                  <div className="truncate font-mono text-xs">
                    {workflow.skill.skillset || "Original comment"}
                    {workflow.skill.flags.length > 0 && `+${workflow.skill.flags.join("+")}`}
                  </div>
                  <div className="text-muted-foreground/70 text-xs">
                    {{ "start-session": "starts a session", "message-session": "messages the session", "queue-session": "queues the comment", "start-thread": "starts a thread for the issue", "start-issue": "has the issue built", "steer-session": "requests active-turn steering" }[workflow.deliver]}
                  </div>
                </TableCell>
                <TableCell className="w-40 pr-4 text-right">
                  <Button size="sm" variant="outline" onClick={() => setEditing(workflowId)}>
                    Edit
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="text-muted-foreground hover:text-destructive ml-1 size-8"
                    onClick={() => repo.mutate((config) => { delete config.workflows[workflowId]; })}
                  >
                    <F7Icon name="xmark" />
                    <span className="sr-only">Remove Workflow</span>
                  </Button>
                </TableCell>
              </TableRow>
            ))}
            {Object.keys(workflows).length === 0 && (
              <TableRow>
                <TableCell className="text-muted-foreground p-6 text-center">
                  No workflows — configure an event to start work. Existing conversations retain their owner.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
        {/* macOS System Settings-style footer bar */}
        <div className="flex items-center border-t px-1 py-0.5">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="size-6"
                onClick={() => {
                  const workflowId = `wf-${randomHex(4)}`;
                  repo.mutate((config) => {
                    config.workflows[workflowId] = {
                      on: "issue.state-changed",
                      when: [{ "issue.state": ["Planning"] }],
                      skill: { skillset: "", flags: [] },
                      deliver: "start-session",
                    };
                  });
                  setEditing(workflowId);
                }}
              >
                <F7Icon name="plus" className="size-3.5" />
                <span className="sr-only">New Workflow</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent>New Workflow</TooltipContent>
          </Tooltip>
        </div>
      </div>
      {editing && workflows[editing] && (
        <WorkflowEditor
          workflowId={editing}
          value={value}
          root={root}
          repo={repo}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

function WorkflowEditor({
  workflowId,
  value,
  root,
  repo,
  onClose,
}: {
  workflowId: string;
  value: ServiceFile;
  root: string;
  repo: RepoConfigDraft;
  onClose(): void;
}) {
  const { host } = useHost();
  const workflow = repo.config!.workflows[workflowId]!;
  const { data: scan } = useQuery(skillsQueryOptions(host.id, root, repo.config!.skillsRoot));
  const skillsets = scan?.installed ? scan.skillsets : [];
  const selected = skillsets.find((entry) => entry.id === workflow.skill.skillset);
  const conditionField = EVENT_CONDITION_FIELD[workflow.on];
  const conditionValues = (workflow.when ?? []).flatMap((condition) => condition[conditionField] ?? []);
  const edit = (change: (workflow: Workflow) => void) =>
    repo.mutate((config) => { change(config.workflows[workflowId]!); });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Workflow: {workflowId}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-4">
          <div className="grid gap-2">
            <Label>Connection</Label>
            <Select
              value={workflow.connectionId ?? "any"}
              onValueChange={(next) => edit((entry) => { entry.connectionId = next === "any" ? undefined : next; })}
            >
              <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="any">Any connection</SelectItem>
                {Object.entries(value.connections).map(([connectionId, connection]) => (
                  <SelectItem key={connectionId} value={connectionId}>{connection.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-2">
            <Label>Event</Label>
            <Select
              value={workflow.on}
              onValueChange={(next) => edit((entry) => {
                entry.on = next as Workflow["on"];
                entry.when = undefined;
                if (next.startsWith("comment.")) {
                  entry.deliver = next === "comment.reaction" ? "steer-session" : "queue-session";
                  entry.skill = { skillset: "", flags: [] };
                  entry.plan = undefined;
                } else if (["queue-session", "start-thread", "start-issue", "steer-session"].includes(entry.deliver)) entry.deliver = "message-session";
              })}
            >
              <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                {Object.entries(EVENT_LABELS).map(([event, label]) => (
                  <SelectItem key={event} value={event}>{label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-2">
            <Label>{workflow.on === "issue.state-changed" ? "States" : workflow.on === "comment.created" ? "Actions" : "Reactions"}</Label>
            <Input
              value={conditionValues.join(", ")}
              placeholder={workflow.on === "issue.state-changed" ? "Planning, In Progress" : workflow.on === "comment.created" ? "create, update" : "Emoji or shortcode"}
              onChange={(event) => edit((entry) => {
                const values = event.target.value.split(",").map((part) => part.trim()).filter(Boolean);
                entry.when = values.length > 0 ? [{ [conditionField]: values }] : undefined;
              })}
            />
            <p className="text-muted-foreground text-xs">
              {workflow.on === "comment.reaction"
                ? "Choose at least one reaction to request steering. "
                : "Comma-separated; any listed value triggers. Leave empty to always trigger. "}
              Richer conditions are editable in the JSON.
            </p>
          </div>
          {!workflow.on.startsWith("comment.") && <div className="grid gap-2">
            <Label>Skillset</Label>
            <Select
              value={workflow.skill.skillset || undefined}
              onValueChange={(next) => edit((entry) => { entry.skill = { skillset: next, flags: [] }; })}
            >
              <SelectTrigger className="w-full">
                <SelectValue placeholder={skillsets.length === 0 ? "No skillsets found" : "Select a skillset"} />
              </SelectTrigger>
              <SelectContent>
                {skillsets.map((entry) => (
                  <SelectItem key={entry.id} value={entry.id}>{entry.id}</SelectItem>
                ))}
                {workflow.skill.skillset && !selected && (
                  <SelectItem value={workflow.skill.skillset}>{workflow.skill.skillset} (missing)</SelectItem>
                )}
              </SelectContent>
            </Select>
          </div>}
          {selected && selected.flags.length > 0 && (
            <div className="grid gap-2">
              <Label>Flags</Label>
              <div className="grid grid-cols-2 gap-2">
                {selected.flags.map((flag) => (
                  <label key={flag.id} className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={workflow.skill.flags.includes(flag.id)}
                      onCheckedChange={(next) => edit((entry) => {
                        const flags = new Set(entry.skill.flags);
                        if (next === true) flags.add(flag.id);
                        else flags.delete(flag.id);
                        entry.skill.flags = [...flags].sort();
                      })}
                    />
                    <span className="truncate font-mono text-xs">{flag.id}</span>
                  </label>
                ))}
              </div>
            </div>
          )}
          <div className="grid gap-2">
            <Label>Delivery</Label>
            <Select
              value={workflow.deliver}
              onValueChange={(next) => edit((entry) => {
                entry.deliver = next as Workflow["deliver"];
                if (entry.deliver !== "start-session") entry.plan = undefined;
              })}
            >
              <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                {workflow.on === "comment.created" ? <><SelectItem value="queue-session">Queue the original comment for its owning session</SelectItem>
                    <SelectItem value="start-thread">Start a thread for the issue when an agent is mentioned</SelectItem>
                    <SelectItem value="start-issue">Have the issue built when an agent is mentioned</SelectItem></>
                  : workflow.on === "comment.reaction" ? <SelectItem value="steer-session">Request steering using the original comment</SelectItem>
                  : <><SelectItem value="start-session">Start a session in a new worktree</SelectItem>
                    <SelectItem value="message-session">Message the issue's running session</SelectItem></>}
              </SelectContent>
            </Select>
          </div>
          {workflow.deliver === "start-session" && (
            <div className="grid gap-2">
              <Label>Plan</Label>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={workflow.plan?.captureToIssue === true}
                  onCheckedChange={(next) => edit((entry) => {
                    entry.plan = next === true ? { captureToIssue: true } : undefined;
                  })}
                />
                <span>Write the plan to the source issue</span>
              </label>
              {workflow.plan && (
                <>
                  <Input
                    value={workflow.plan.thenState ?? ""}
                    placeholder="Then move issue to state (optional)"
                    onChange={(event) => edit((entry) => {
                      const state = event.target.value.trim();
                      entry.plan = { captureToIssue: true, ...(state ? { thenState: state } : {}) };
                    })}
                  />
                  <p className="text-muted-foreground text-xs">
                    The session starts in plan mode; the plan is saved under "## Implementation
                    Plan" in the issue description before the state changes. Claude only.
                  </p>
                </>
              )}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
