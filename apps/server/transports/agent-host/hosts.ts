import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";

import type { PrismaClient } from "../../../../generated/prisma/client.ts";
import { agentHostFolder, agentHostIds, agentHostStore, currentAgentHost, nextAgentHost } from "../../../../lib/agent-host.ts";
import type { ServerConfig } from "../../../../lib/config.ts";
import { agentHostVersion, uninstallAgentHost } from "../../../../management/agent-host.ts";
import type { AgentHost, AgentHostEvent, AgentHostUpdate, OpenTurn, OwnedSession } from "../../../../types/runtime/agent-host.ts";
import { nothingUnsaved } from "../../../host/store.ts";
import { takeOverFromHost } from "../../services/sessions/interrupted-turns.ts";
import { AgentHostClient } from "./client.ts";

const REMOVE_CHECK_MS = 2_000;

interface Host { id: string; folder: string; client: AgentHostClient }
interface Options { uninstall?: (id: string) => Promise<void>; awayMs?: number }

/** The active agent host, and older ones that are finishing their turns after an update. Each request goes to the host
 * that has the session. Everything the older ones don't have belongs to the active one. */
export class AgentHosts implements AgentHost, AgentHostUpdate {
  readonly openTurns: OpenTurn[];
  /** The sessions of older hosts. */
  private readonly old = new Map<string, Host>();
  private readonly handingOver = new Map<string, Promise<void>>();
  /** Who to answer, by question ID, and who to confirm to, by the host's own ID. */
  private readonly asking = new Map<string, Host>();
  private readonly eventSources = new Map<string, Host>();
  private readonly timer: Timer;
  private removing = false;

  private constructor(private readonly prisma: PrismaClient, private readonly active: Host, private draining: Host[], private readonly uninstall: (id: string) => Promise<void>) {
    // Oldest first, as a session's turns are followed in this order.
    this.openTurns = [...draining, active].flatMap(({ client }) => client.openTurns);
    this.timer = setInterval(() => void this.removeEmpty(), REMOVE_CHECK_MS);
    this.timer.unref();
  }

  /** What the hosts have counts, not what the last server wrote down, because that one can have died at any moment. */
  static async connect(prisma: PrismaClient, config: ServerConfig, { uninstall = (id) => uninstallAgentHost(config, id), awayMs }: Options = {}): Promise<AgentHosts> {
    const { installRoot } = config;
    const activeId = currentAgentHost(installRoot), next = nextAgentHost(installRoot);
    const connect = async (id: string): Promise<Host> => {
      const folder = agentHostFolder(installRoot, id);
      return { id, folder, client: await AgentHostClient.connect(folder, { awayMs }) };
    };
    const older = agentHostIds(installRoot).filter((id) => id !== activeId && id !== next);
    const [active, ...draining] = await Promise.all([connect(activeId), ...older.map((id) => connect(id).catch(async (error) => {
      // Half removed, or broken. Uninstalled first, so it can't come back for the turns that are taken from it.
      console.warn(`Agent host ${id} is removed: ${error instanceof Error ? error.message : String(error)}`);
      await uninstall(id);
      await takeOverFromHost(prisma, agentHostFolder(installRoot, id));
      rmSync(agentHostFolder(installRoot, id), { recursive: true, force: true });
    }))]);
    const hosts = new AgentHosts(prisma, active, draining.filter((host) => host !== undefined), uninstall);
    await hosts.load();
    return hosts;
  }

  private get all(): Host[] {
    return [this.active, ...this.draining];
  }

  private of(sessionId: string): AgentHostClient {
    return (this.old.get(sessionId) ?? this.active).client;
  }

  private async load(): Promise<void> {
    for (const host of this.draining) {
      const owned = await host.client.ownedSessions({ requestId: randomUUID() });
      for (const { sessionId } of [...owned, ...host.client.openTurns]) this.old.set(sessionId, host);
    }
    await this.prisma.hostInstance.deleteMany({ where: { id: { notIn: this.all.map(({ id }) => id) } } });
    for (const { id, folder } of this.all) {
      const instance = { version: agentHostVersion(path.join(folder, "app")), folder, state: id === this.active.id ? "active" : "draining" };
      await this.prisma.hostInstance.upsert({ where: { id }, create: { id, ...instance }, update: instance });
    }
    // Not through Prisma, which would also change `updatedAt`. Recovery compares that with when the agent stopped.
    await this.prisma.$executeRaw`UPDATE "RuntimeSession" SET "hostId" = ${this.active.id} WHERE "hostId" IS NOT NULL AND "hostId" != ${this.active.id}`;
    for (const [sessionId, { id }] of this.old) await this.saveHost(sessionId, id);
  }

  private async saveHost(sessionId: string, hostId: string): Promise<void> {
    await this.prisma.$executeRaw`UPDATE "RuntimeSession" SET "hostId" = ${hostId} WHERE "id" = ${sessionId} AND "hostId" IS NOT ${hostId}`;
  }

  /** Where the session's agent starts. That's its old host only until it's handed over. */
  private async forStart(sessionId: string): Promise<AgentHostClient> {
    await this.handingOver.get(sessionId)?.catch(() => undefined);
    await this.saveHost(sessionId, (this.old.get(sessionId) ?? this.active).id);
    return this.of(sessionId);
  }

  readonly startSession: AgentHost["startSession"] = async (request) => (await this.forStart(request.sessionId)).startSession(request);
  readonly resumeSession: AgentHost["resumeSession"] = async (request) => (await this.forStart(request.sessionId)).resumeSession(request);
  readonly closeSession: AgentHost["closeSession"] = (request) => this.of(request.sessionId).closeSession(request);
  readonly forgetSession: AgentHost["forgetSession"] = (request) => this.of(request.sessionId).forgetSession(request);
  readonly moveSession: AgentHost["moveSession"] = (request) => this.of(request.sessionId).moveSession(request);
  readonly setMode: AgentHost["setMode"] = (request) => this.of(request.sessionId).setMode(request);
  readonly setConfigOption: AgentHost["setConfigOption"] = (request) => this.of(request.sessionId).setConfigOption(request);
  readonly startTurn: AgentHost["startTurn"] = (request) => this.of(request.sessionId).startTurn(request);
  readonly cancelTurn: AgentHost["cancelTurn"] = (request) => this.of(request.sessionId).cancelTurn(request);
  readonly cancelSession: AgentHost["cancelSession"] = (request) => this.of(request.sessionId).cancelSession(request);
  // acpx names a record after its session. All hosts can read all of them.
  readonly readRecord: AgentHost["readRecord"] = (request) => this.of(request.acpxRecordId).readRecord(request);
  readonly readHistory: AgentHost["readHistory"] = (request) => this.of(request.session.acpxRecordId ?? "").readHistory(request);
  readonly assertStopped: AgentHost["assertStopped"] = (request) => this.of(request.process.acpxRecordId).assertStopped(request);

  readonly ownedSessions = async ({ requestId, sessionIds }: Parameters<AgentHost["ownedSessions"]>[0]): Promise<OwnedSession[]> => {
    const owned = await Promise.all(this.all.map(async (host) => {
      const ids = sessionIds?.filter((id) => (this.old.get(id) ?? this.active) === host);
      return ids?.length === 0 ? [] : await host.client.ownedSessions({ requestId, sessionIds: ids });
    }));
    return owned.flat();
  };

  readonly answerQuestion: AgentHost["answerQuestion"] = async (request) => {
    const host = this.asking.get(request.questionId);
    this.asking.delete(request.questionId);
    await host?.client.answerQuestion(request);
  };

  readonly confirmEvents: NonNullable<AgentHost["confirmEvents"]> = async (request) => {
    await this.eventSources.get(request.hostId)?.client.confirmEvents(request);
  };

  subscribe(listener: (event: AgentHostEvent) => void): () => void {
    const stops = this.all.map((host) => host.client.subscribe((event) => {
      if (event.hostId) this.eventSources.set(event.hostId, host);
      if (event.kind === "question") this.asking.set(event.questionId, host);
      if (event.kind === "questionClosed") this.asking.delete(event.questionId);
      listener(event);
    }));
    return () => { for (const stop of stops) stop(); };
  }

  sessionsToHandOver(): string[] {
    return [...this.old.keys()];
  }

  async handOver(sessionId: string): Promise<void> {
    const from = this.old.get(sessionId);
    if (!from) return;
    const request = { requestId: randomUUID(), sessionId };
    const handOver = (async () => {
      await from.client.closeSession({ ...request, reason: "The agent host was updated", keepConversation: true });
      await from.client.forgetSession({ ...request, requestId: randomUUID(), what: "everything" });
      await this.saveHost(sessionId, this.active.id);
      this.old.delete(sessionId);
    })();
    this.handingOver.set(sessionId, handOver);
    try { await handOver; } finally { this.handingOver.delete(sessionId); }
  }

  /** Removes hosts that have no sessions left, and whose events are all saved. */
  private async removeEmpty(): Promise<void> {
    if (this.removing) return;
    this.removing = true;
    try {
      for (const host of this.draining) {
        const store = agentHostStore(host.folder);
        if ([...this.old.values()].includes(host) || existsSync(store) && !nothingUnsaved(store)) continue;
        // Whatever fails from here, the next server finishes it.
        this.draining = this.draining.filter((other) => other !== host);
        host.client.close();
        await this.uninstall(host.id);
        rmSync(host.folder, { recursive: true, force: true });
        await this.prisma.hostInstance.delete({ where: { id: host.id } });
      }
    } catch (error) {
      console.error("An old agent host couldn't be removed:", error);
    } finally { this.removing = false; }
  }

  /** Leaves the hosts and their turns running. */
  close(): void {
    clearInterval(this.timer);
    for (const { client } of this.all) client.close();
  }
}
