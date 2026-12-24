import type { AcpSessionRecord } from "acpx/runtime";
import type {
  CreateElicitationRequest,
  McpServer,
  RequestPermissionRequest,
  SessionConfigOption,
  SessionNotification,
} from "@agentclientprotocol/sdk";

import type { AgentPermissionDecision, AgentRuntimeMessage } from "./agent-runtime.ts";
import type { ProviderId } from "./provider.ts";

/**
 * Runs agents for the server. The server decides what may run and keeps the records; the host starts agents,
 * runs their turns and passes on their questions.
 *
 * They can be separate processes, so everything that crosses this interface must survive JSON.
 */
export interface AgentHost {
  /** Starts the agent, or loads its saved conversation. */
  startSession(request: StartSessionRequest): Promise<HostSession>;
  /** Uses the agent that's already running, if there is one. `started` is false then. */
  resumeSession(request: ResumeSessionRequest): Promise<HostAgentIdentity & { started: boolean }>;
  /** Stops the agent, which the host still owns until `forgetSession`. `closed` is false if it had none. */
  closeSession(request: CloseSessionRequest): Promise<{ closed: boolean }>;
  forgetSession(request: ForgetSessionRequest): Promise<void>;
  /** Stops the agent and makes its saved conversation resume in another folder. */
  moveSession(request: MoveSessionRequest): Promise<void>;
  setMode(request: SetModeRequest): Promise<HostSessionStatus>;
  setConfigOption(request: SetConfigOptionRequest): Promise<{ configOptions: SessionConfigOption[] }>;
  /** Resolves once the turn is accepted. What happens in it arrives as events, ending with `turnFinished`. */
  startTurn(request: StartTurnRequest): Promise<void>;
  /** Does nothing if the turn is over. */
  cancelTurn(request: CancelTurnRequest): Promise<void>;
  /** Cancels whatever the agent is doing outside a turn that the server started. */
  cancelSession(request: CancelSessionRequest): Promise<void>;
  /** An answer to a question that's no longer open is ignored. */
  answerQuestion(request: AnswerQuestionRequest): Promise<void>;
  /** What the host holds for these sessions, or for all of them. Sessions it holds nothing for are left out. */
  ownedSessions(request: OwnedSessionsRequest): Promise<OwnedSession[]>;
  readRecord(request: ReadRecordRequest): Promise<AcpSessionRecord | null>;
  readHistory(request: ReadHistoryRequest): Promise<AgentRuntimeMessage[]>;
  /** Throws unless the process in a saved record is proven to have stopped. */
  assertStopped(request: AssertStoppedRequest): Promise<void>;
  subscribe(listener: (event: AgentHostEvent) => void): () => void;
  /** Only in a host that outlives the server. It keeps each event, and sends it to the next server, until it's confirmed.
   * Confirming the end of a turn confirms all of it, so a server that starts during one gets the turn from its start. */
  confirmEvents?(request: ConfirmEventsRequest): Promise<void>;
}

/** Only with hosts that can be replaced. An old one finishes its turns, then gives up its sessions one by one. */
export interface AgentHostUpdate {
  /** Sessions that must change to the new host once the turns they have are over. */
  sessionsToHandOver(): string[];
  /** Stops the session's agent in the old host. The new one resumes it with the next message. */
  handOver(sessionId: string): Promise<void>;
}

interface HostRequest {
  /** The same when a request is sent again, so that the host does it once. */
  requestId: string;
}

interface SessionRequest extends HostRequest {
  sessionId: string;
}

interface AgentLaunch extends SessionRequest {
  agent: ProviderId;
  cwd: string;
  sessionOptions?: { model?: string; systemPrompt?: string; env?: Record<string, string> };
  /** These three only count when the host has no connection for the session yet. */
  agentCommands: Partial<Record<ProviderId, string[]>>;
  mcpServers: McpServer[];
  /** Send permission requests as questions. Otherwise they are approved straight away. */
  askPermission: boolean;
}

export type StartSessionRequest = AgentLaunch;

export interface ResumeSessionRequest extends AgentLaunch {
  /** Where to run instead of `cwd`, which the saved conversation keeps. */
  executionCwd?: string;
  /** For a conversation that the agent has but acpx has no record of. */
  resumeSessionId?: string;
}

export interface CloseSessionRequest extends SessionRequest {
  reason: string;
  /** The conversation can be resumed later. */
  keepConversation?: boolean;
}

export interface ForgetSessionRequest extends SessionRequest {
  /** `connection` is the agent and its settings. `everything` is also the folder it was redirected to. */
  what: "agent" | "connection" | "everything";
}

export interface MoveSessionRequest extends SessionRequest {
  acpxRecordId: string | null;
  cwd: string;
}

export interface SetModeRequest extends SessionRequest {
  mode: string;
}

export interface SetConfigOptionRequest extends SessionRequest {
  key: string;
  value: string;
}

/** Its `requestId` is the turn's ID in events and in `cancelTurn`. */
export interface StartTurnRequest extends SessionRequest {
  text: string;
  mode: "prompt" | "steer";
  /** Send the agent's input questions. Otherwise acpx answers them. */
  askInput: boolean;
}

export interface CancelTurnRequest extends SessionRequest {
  turnId: string;
  reason?: string;
}

export interface CancelSessionRequest extends SessionRequest {
  reason?: string;
}

/** Null leaves it to the host, which approves. */
export type PermissionAnswer = AgentPermissionDecision | null;

export type InputAnswer =
  | { action: "accept"; content: Record<string, unknown> | null }
  | { action: "decline" }
  | { action: "cancel" };

export interface AnswerQuestionRequest extends HostRequest {
  questionId: string;
  answer: PermissionAnswer | InputAnswer;
}

export interface OwnedSessionsRequest extends HostRequest {
  sessionIds?: string[];
}

export interface ReadRecordRequest extends HostRequest {
  acpxRecordId: string;
}

export interface ReadHistoryRequest extends HostRequest {
  session: SavedSessionIdentity;
  /** A closed session's file is only read, and must match the session exactly. */
  closed: boolean;
}

export interface AssertStoppedRequest extends HostRequest {
  process: Pick<AcpSessionRecord, "acpxRecordId" | "pid" | "agentStartedAt" | "lastPromptAt" | "lastAgentExitAt">;
  /** Without a process ID, its recorded exit must be later than this (ms). */
  activeSince?: number;
  /** How long to give it to stop. */
  waitMs?: number;
}

export interface ConfirmEventsRequest extends HostRequest {
  hostId: string;
  numbers: number[];
}

/** A turn that is running, or whose `turnFinished` isn't confirmed. */
export interface OpenTurn {
  turnId: string;
  sessionId: string;
}

export interface SavedSessionIdentity {
  acpxRecordId: string | null;
  acpxSessionId: string | null;
  agentSessionId: string | null;
  cwd: string;
}

export interface HostSessionStatus {
  agentSessionId?: string;
  configOptions: SessionConfigOption[];
}

/** The IDs a running agent goes by. */
export interface HostAgentIdentity {
  acpxRecordId?: string;
  acpxSessionId?: string;
  agentSessionId?: string;
}

export type HostSession = HostAgentIdentity & HostSessionStatus;

export interface OwnedSession {
  sessionId: string;
  agent: HostAgentIdentity | null;
  connection: boolean;
  executionDirectory: boolean;
}

export type HostTurnResult =
  | { status: "completed" | "cancelled"; stopReason?: string; session: HostSessionStatus }
  | { status: "failed"; error: string; session?: HostSessionStatus }
  /** The host stopped during the turn, and its agents with it. */
  | { status: "interrupted" };

export type AgentHostEvent = {
  sessionId: string;
  /** When it happened (ms). */
  at: number;
  /** Only from a host with `confirmEvents`. */
  number?: number;
  /** Whose number it is. */
  hostId?: string;
} & (
  | { kind: "turnStarted"; turnId: string }
  | { kind: "update"; turnId: string; update: SessionNotification["update"] }
  | { kind: "turnFinished"; turnId: string; result: HostTurnResult }
  | { kind: "question"; questionId: string; questionKind: "permission"; question: RequestPermissionRequest }
  | { kind: "question"; questionId: string; questionKind: "input"; turnId: string; question: CreateElicitationRequest }
  /** The agent stopped waiting, because its turn was cancelled or ended. */
  | { kind: "questionClosed"; questionId: string }
);
