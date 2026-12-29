import { randomUUID } from "node:crypto";
import path from "node:path";

import * as acp from "@agentclientprotocol/sdk";
import { z } from "zod";

import type { ServerConfig } from "../../../lib/config.ts";
import { PROVIDERS } from "../../../lib/providers.ts";
import { PROVIDER_IDS, ProviderIdSchema } from "../../../types/runtime/index.ts";
import type {
  AgentElicitationHandler,
  AgentRuntimeSession,
  AgentRuntimeTurn,
  AgentRuntimeTurnResult,
  AgentRuntimeUpdateEvent,
  AgentSessionRuntime,
} from "../../../types/runtime/index.ts";
import { acpLog } from "./log.ts";
import type { SharedTurns, SharedUpdate } from "./shared-turns.ts";
import { TURN_INTERRUPTED } from "../services/sessions/turn-ids.ts";
import { noteReceived, ReceivedSchema, type Received, type TurnFollower } from "./turn-follower.ts";

const PROVIDER_ID = "provider";
const MODEL_ID = "model";
const MODE_ID = "mode";
const REASONING_ID = "reasoning_effort";
const FAST_MODE_ID = "fast_mode";

/** What our bridge adds, so that a request it sends again after a restart isn't done twice. */
const BridgeMetaSchema = z.object({
  remoteAgentRequestId: z.uuid().optional(),
  /** Only on a prompt that was sent before. */
  remoteAgentReceived: ReceivedSchema.optional(),
});

function bridgeMeta(params: { _meta?: Record<string, unknown> | null }) {
  const parsed = BridgeMetaSchema.safeParse(params._meta ?? {});
  if (!parsed.success) throw acp.RequestError.invalidParams({ message: "invalid Remote Agent bridge metadata" });
  return parsed.data;
}

function promptText(blocks: acp.ContentBlock[]): string {
  return blocks
    .flatMap((block) => {
      if (block.type === "text") return [block.text];
      if (block.type === "resource_link") return [block.uri];
      return [];
    })
    .join("\n")
    .trim();
}

function isSelect(
  option: acp.SessionConfigOption,
): option is acp.SessionConfigOption & { type: "select" } {
  return option.type === "select";
}

function optionIsModel(option: acp.SessionConfigOption): boolean {
  return option.category === "model" || option.id === "model";
}

function optionIsMode(option: acp.SessionConfigOption): boolean {
  return option.category === "mode" || option.id === "mode";
}

function optionIsReasoning(option: acp.SessionConfigOption): boolean {
  return (
    option.category === "thought_level" ||
    option.id === "effort" ||
    option.id === "reasoning_effort" ||
    option.id === "thinking"
  );
}

function optionIsFastMode(option: acp.SessionConfigOption): boolean {
  const id = option.id.toLowerCase();
  return (
    id === "fast_mode" ||
    id === "speed" ||
    id === "service_tier" ||
    (option.category === "model_config" && /fast|speed|service tier/i.test(option.name))
  );
}

function normalizeSelect(
  option: acp.SessionConfigOption,
  id: string,
  category: acp.SessionConfigOptionCategory,
): acp.SessionConfigOption {
  return isSelect(option)
    ? { ...option, id, category }
    : option;
}

function fastModeValue(option: acp.SessionConfigOption): boolean {
  if (option.type === "boolean") return option.currentValue;
  return /^(fast|priority|true|on)$/i.test(option.currentValue);
}

function fastSelectValues(option: acp.SessionConfigOption): {
  enabled: string;
  disabled: string;
} {
  if (!isSelect(option)) return { enabled: "true", disabled: "false" };
  const enabled = option.options
    .flatMap((entry) => ("options" in entry ? entry.options : [entry]))
    .find((entry) => /fast|priority/i.test(`${entry.value} ${entry.name}`))
    ?.value;
  const disabled = option.options
    .flatMap((entry) => ("options" in entry ? entry.options : [entry]))
    .find((entry) => /default|standard|normal|off/i.test(`${entry.value} ${entry.name}`))
    ?.value;
  return {
    enabled: enabled ?? "fast",
    disabled: disabled ?? "default",
  };
}

export class RemoteAgentAcpAgent implements acp.Agent {
  private booleanConfigOptions = false;
  /** The attached client's self-reported name (from initialize); the
      protocol is client-agnostic — Zed, bb, T3 Code, or anything else. */
  private clientName = "ACP client";
  private readonly activeTurns = new Map<string, AgentRuntimeTurn>();
  private readonly openPrompts = new Map<string, AbortController>();
  /** Sessions the client is showing. */
  private readonly opened = new Set<string>();
  /** The turns this client started, which its prompts are answered with. */
  private readonly ownTurns = new Set<string>();
  /** The turn from elsewhere that each session is being sent. */
  private readonly otherTurns = new Map<string, string>();

  constructor(
    private readonly connection: acp.AgentSideConnection,
    private readonly runtime: AgentSessionRuntime,
    private readonly config: ServerConfig,
    private readonly turns?: TurnFollower,
    private readonly shared?: SharedTurns,
  ) {}

  /** Shows what was asked and answered elsewhere, from the start of a turn or not at all. */
  showOther({ sessionId, turnId, first, update }: SharedUpdate): void {
    if (first && this.opened.has(sessionId) && !this.ownTurns.has(turnId)) this.otherTurns.set(sessionId, turnId);
    if (this.otherTurns.get(sessionId) !== turnId) return;
    void this.sendUpdate(sessionId, { update }, { remoteAgentOtherTurn: true }).catch(() => undefined);
  }

  async initialize(
    params: acp.InitializeRequest,
  ): Promise<acp.InitializeResponse> {
    this.booleanConfigOptions =
      params.clientCapabilities?.session?.configOptions?.boolean != null;
    this.clientName = params.clientInfo?.title ?? params.clientInfo?.name ?? "ACP client";
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentInfo: {
        name: "remote-agent",
        title: "Remote Agent",
        version: "0.1.0",
      },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: false,
          audio: false,
          embeddedContext: false,
        },
        sessionCapabilities: {
          list: {},
          resume: {},
          close: {},
        },
        _meta: { remoteAgentFollowsTurns: Boolean(this.turns) },
      },
    };
  }

  async authenticate(): Promise<acp.AuthenticateResponse> {
    return {};
  }

  async newSession(
    params: acp.NewSessionRequest,
  ): Promise<acp.NewSessionResponse> {
    const logicalKey = `acp:${bridgeMeta(params).remoteAgentRequestId ?? randomUUID()}`;
    const session = await this.runtime.ensureSession({
      sessionKey: logicalKey,
      name: `${this.clientName} · ${path.basename(params.cwd) || "session"}`,
      agent: this.config.acp.providerId,
      cwd: params.cwd,
      worktreePath: params.cwd,
      executionTarget: this.config.machine,
      machineId: this.config.machine,
      role: "primary",
      lifecycle: "persistent",
      model: this.config.acp.model,
      systemPrompt: "An ACP client session was created. Wait for the user's request.",
    });
    this.publishUsageAfterSetup(session);
    return {
      sessionId: session.id,
      configOptions: this.configOptions(session),
      modes: this.sessionModes(session),
      _meta: this.sessionMeta(session),
    };
  }

  async loadSession(
    params: acp.LoadSessionRequest,
  ): Promise<acp.LoadSessionResponse> {
    const session = await this.requireSession(params.sessionId);
    for (const message of await this.runtime.history(session.id)) {
      await this.connection.sessionUpdate({
        sessionId: session.id,
        update: {
          sessionUpdate:
            message.role === "user"
              ? "user_message_chunk"
              : "agent_message_chunk",
          content: { type: "text", text: message.text },
        },
      });
    }
    this.opened.add(session.id);
    this.publishUsageAfterSetup(session);
    return {
      configOptions: this.configOptions(session),
      modes: this.sessionModes(session),
      _meta: this.sessionMeta(session),
    };
  }

  async resumeSession(
    params: acp.ResumeSessionRequest,
  ): Promise<acp.ResumeSessionResponse> {
    const session = await this.requireSession(params.sessionId);
    this.opened.add(session.id);
    this.publishUsageAfterSetup(session);
    return {
      configOptions: this.configOptions(session),
      modes: this.sessionModes(session),
      _meta: this.sessionMeta(session),
    };
  }

  async closeSession(
    params: acp.CloseSessionRequest,
  ): Promise<acp.CloseSessionResponse> {
    this.opened.delete(params.sessionId);
    if ((await this.runtime.getSession(params.sessionId))?.status === "closed") return {};
    await this.runtime.close(params.sessionId, `Closed by ${this.clientName}`);
    return {};
  }

  async listSessions(
    params: acp.ListSessionsRequest = {},
  ): Promise<acp.ListSessionsResponse> {
    const sessions = await this.runtime.listSessions({
      cwd: params.cwd ?? undefined,
    });
    return {
      sessions: sessions.map((session) => ({
        sessionId: session.id,
        title: session.name ?? session.id,
        cwd: session.cwd,
        updatedAt: undefined,
        _meta: this.sessionMeta(session),
      })),
    };
  }

  async setSessionMode(
    params: acp.SetSessionModeRequest,
  ): Promise<acp.SetSessionModeResponse> {
    await this.runtime.setMode(params.sessionId, params.modeId);
    return {};
  }

  async setSessionConfigOption(
    params: acp.SetSessionConfigOptionRequest,
  ): Promise<acp.SetSessionConfigOptionResponse> {
    let session = await this.requireSession(params.sessionId);
    if (params.configId === PROVIDER_ID) {
      if (typeof params.value !== "string") {
        throw acp.RequestError.invalidParams({ message: "provider must be a select value" });
      }
      const provider = ProviderIdSchema.safeParse(params.value);
      if (!provider.success) {
        throw acp.RequestError.invalidParams({ message: "unsupported provider" });
      }
      session = await this.runtime.switchAgent(session.id, provider.data);
      return { configOptions: this.configOptions(session) };
    }

    const upstream = this.upstreamOption(session, params.configId);
    if (!upstream) {
      throw acp.RequestError.invalidParams({
        message: `unknown configuration option ${params.configId}`,
      });
    }

    let value: string;
    if (params.configId === FAST_MODE_ID) {
      const enabled =
        typeof params.value === "boolean"
          ? params.value
          : /^(fast|true|on)$/i.test(params.value);
      if (upstream.type === "boolean") {
        throw acp.RequestError.invalidParams({
          message:
            "the installed acpx runtime cannot yet forward upstream boolean controls",
        });
      }
      const values = fastSelectValues(upstream);
      value = enabled ? values.enabled : values.disabled;
    } else {
      if (typeof params.value !== "string") {
        throw acp.RequestError.invalidParams({ message: "select value required" });
      }
      value = params.value;
    }

    const complete = await this.runtime.setConfigOption(
      session.id,
      upstream.id,
      value,
    );
    session = { ...session, configOptions: complete };
    return { configOptions: this.configOptions(session) };
  }

  async prompt(params: acp.PromptRequest): Promise<acp.PromptResponse> {
    const message = promptText(params.prompt);
    if (!message) {
      throw acp.RequestError.invalidParams({ message: "text prompt required" });
    }
    // From the start, because a cancel can arrive before there's a turn to cancel.
    const cancel = new AbortController();
    this.openPrompts.set(params.sessionId, cancel);
    this.opened.add(params.sessionId);
    try {
      return await this.runPrompt(params, message, cancel.signal);
    } finally {
      if (this.openPrompts.get(params.sessionId) === cancel) this.openPrompts.delete(params.sessionId);
    }
  }

  private async runPrompt(params: acp.PromptRequest, message: string, cancelled: AbortSignal): Promise<acp.PromptResponse> {
    await this.requireSession(params.sessionId);
    // Planning questions surface as ACP elicitations; forward them to this
    // client and relay its answer. A client that can't render them (or
    // errors) cancels the question rather than fabricating an answer.
    const onElicitation: AgentElicitationHandler = async (request) => {
      try {
        return await this.connection.createElicitation(request);
      } catch (error) {
        if (this.connection.signal.aborted) throw error;
        return { action: "cancel" };
      }
    };
    const { remoteAgentRequestId, remoteAgentReceived } = bridgeMeta(params);
    let requestId = remoteAgentRequestId;
    let received = requestId ? remoteAgentReceived : undefined;
    while (true) {
      if (this.turns && requestId && received) {
        const followed = await this.followTurn({ sessionId: params.sessionId, requestId, prompt: message, received, cancelled, onElicitation });
        if (!("sendAs" in followed)) return this.promptResponse(followed);
        requestId = followed.sendAs;
      }
      if (cancelled.aborted) return this.promptResponse({ status: "cancelled" });
      const turn = this.runtime.startTurn({ requestId, sessionId: params.sessionId, text: message, mode: "prompt", onElicitation });
      this.ownTurns.add(turn.requestId);
      this.shared?.prompted(turn.requestId, message);
      const ran = await this.runTurn(params.sessionId, turn);
      // The agent host stopped, but this server didn't, and it continues the turn.
      const goesOn = this.turns && this.runtime.turnsOutliveServer && ran.result.stopReason === TURN_INTERRUPTED && !this.connection.signal.aborted;
      if (!goesOn) return this.promptResponse(ran.result);
      ({ requestId } = turn);
      ({ received } = ran);
    }
  }

  private followTurn(input: Pick<Parameters<TurnFollower["follow"]>[0], "sessionId" | "requestId" | "prompt" | "received" | "cancelled" | "onElicitation">) {
    return this.turns!.follow({ ...input, closed: this.connection.signal, onUpdate: (event) => this.sendUpdate(input.sessionId, event) });
  }

  private async runTurn(sessionId: string, turn: AgentRuntimeTurn): Promise<{ result: AgentRuntimeTurnResult; received: Received }> {
    const received: Received = { turnId: null, index: -1, text: "" };
    this.turns?.started(turn.requestId, turn.result);
    this.activeTurns.set(sessionId, turn);
    try {
      for await (const event of turn.events) {
        if (event.kind !== "update") continue;
        await this.sendUpdate(sessionId, event);
        noteReceived(received, event.update, event.id);
      }
      return { result: await turn.result, received };
    } finally {
      if (this.activeTurns.get(sessionId) === turn) this.activeTurns.delete(sessionId);
    }
  }

  private async sendUpdate(sessionId: string, event: Pick<AgentRuntimeUpdateEvent, "update"> & { id?: string }, meta?: Record<string, unknown>): Promise<void> {
    const update = event.update.sessionUpdate === "config_option_update"
      ? {
          sessionUpdate: "config_option_update" as const,
          configOptions: this.configOptions({
            ...(await this.requireSession(sessionId)),
            configOptions: event.update.configOptions,
          }),
        }
      : event.update;
    await this.connection.sessionUpdate({
      sessionId,
      update,
      ...(event.id || meta ? { _meta: { ...meta, ...(event.id ? { remoteAgentUpdateId: event.id } : {}) } } : {}),
    });
  }

  private promptResponse(result: AgentRuntimeTurnResult): acp.PromptResponse {
    if (result.status === "failed") throw new Error(result.error ?? "agent turn failed");
    return {
      stopReason:
        result.status === "cancelled"
          ? "cancelled"
          : this.stopReason(result.stopReason),
    };
  }

  async cancel(params: acp.CancelNotification): Promise<void> {
    const prompt = this.openPrompts.get(params.sessionId);
    prompt?.abort();
    const active = this.activeTurns.get(params.sessionId);
    if (active) await active.cancel(`Cancelled by ${this.clientName}`);
    else if (!prompt) {
      await this.runtime
        .cancel(params.sessionId, `Cancelled by ${this.clientName}`)
        .catch((error) => acpLog(`cancel failed for ${params.sessionId}`, error));
    }
  }

  /** First-class ACP mode state, derived from the provider's mode config
      option so clients that render `modes` (rather than config options) get
      the same picker. */
  private sessionModes(
    session: AgentRuntimeSession,
  ): acp.SessionModeState | null {
    const option = session.configOptions.find(optionIsMode);
    if (!option || option.type !== "select") return null;
    const flattened = option.options.flatMap((entry) =>
      "options" in entry ? entry.options : [entry],
    );
    if (flattened.length === 0) return null;
    return {
      currentModeId: option.currentValue,
      availableModes: flattened.map((entry) => ({
        id: entry.value,
        name: entry.name,
      })),
    };
  }

  private configOptions(session: AgentRuntimeSession): acp.SessionConfigOption[] {
    const normalized: acp.SessionConfigOption[] = [
      {
        id: PROVIDER_ID,
        name: "Provider",
        description: "Agent provider backing this session.",
        category: "_provider",
        type: "select",
        currentValue: session.agent,
        options: PROVIDER_IDS.map((value) => ({ value, name: PROVIDERS[value].label })),
      },
    ];
    let model = false;
    let mode = false;
    let reasoning = false;
    let fast = false;
    for (const option of session.configOptions) {
      if (!model && optionIsModel(option)) {
        normalized.push(normalizeSelect(option, MODEL_ID, "model"));
        model = true;
      } else if (!mode && optionIsMode(option)) {
        normalized.push(normalizeSelect(option, MODE_ID, "mode"));
        mode = true;
      } else if (!reasoning && optionIsReasoning(option)) {
        normalized.push(normalizeSelect(option, REASONING_ID, "thought_level"));
        reasoning = true;
      } else if (!fast && optionIsFastMode(option)) {
        const currentValue = fastModeValue(option);
        normalized.push(
          this.booleanConfigOptions
            ? {
                id: FAST_MODE_ID,
                name: "Fast Mode",
                description: "Use the provider's faster service tier when available.",
                category: "model_config",
                type: "boolean",
                currentValue,
              }
            : {
                id: FAST_MODE_ID,
                name: "Fast Mode",
                description: "Use the provider's faster service tier when available.",
                category: "model_config",
                type: "select",
                currentValue: currentValue ? "fast" : "default",
                options: [
                  { value: "default", name: "Standard" },
                  { value: "fast", name: "Fast" },
                ],
              },
        );
        fast = true;
      } else {
        normalized.push(option);
      }
    }
    return normalized;
  }

  private upstreamOption(
    session: AgentRuntimeSession,
    configId: string,
  ): acp.SessionConfigOption | null {
    if (configId === MODEL_ID) {
      return session.configOptions.find(optionIsModel) ?? null;
    }
    if (configId === MODE_ID) {
      return session.configOptions.find(optionIsMode) ?? null;
    }
    if (configId === REASONING_ID) {
      return session.configOptions.find(optionIsReasoning) ?? null;
    }
    if (configId === FAST_MODE_ID) {
      return session.configOptions.find(optionIsFastMode) ?? null;
    }
    return session.configOptions.find((option) => option.id === configId) ?? null;
  }

  private async requireSession(sessionId: string): Promise<AgentRuntimeSession> {
    const session = await this.runtime.getSession(sessionId);
    if (!session || session.status === "closed") {
      throw acp.RequestError.resourceNotFound(sessionId);
    }
    return session;
  }

  private publishUsageAfterSetup(session: AgentRuntimeSession): void {
    if (!session.usage) return;
    queueMicrotask(() => {
      void this.connection.sessionUpdate({
        sessionId: session.id,
        update: { sessionUpdate: "usage_update", ...session.usage! },
      }).catch((error) => acpLog(`usage restore failed for ${session.id}`, error));
    });
  }

  private sessionMeta(session: AgentRuntimeSession): Record<string, unknown> {
    return {
      remoteAgentSessionId: session.id,
      acpxRecordId: session.acpxRecordId,
      acpxSessionId: session.acpxSessionId,
      agentSessionId: session.agentSessionId,
      cwd: session.cwd,
      agent: session.agent,
      executionTarget: session.executionTarget,
    };
  }

  private stopReason(value: string | undefined): acp.StopReason {
    return value === "max_tokens" ||
        value === "max_turn_requests" ||
        value === "refusal" ||
        value === "cancelled"
      ? value
      : "end_turn";
  }
}
