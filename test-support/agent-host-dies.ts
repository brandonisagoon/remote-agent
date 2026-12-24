/** Preload for an agent host that dies once it has accepted a turn, before the agent gets the prompt. */
import { AcpxAgentHost } from "../apps/host/agent-host.ts";

AcpxAgentHost.prototype.startTurn = async () => { process.kill(process.pid, "SIGKILL"); };
