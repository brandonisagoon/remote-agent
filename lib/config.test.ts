import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { readConfig, routeWebhookRepository } from "./config.ts";
import { removeRepository } from "./config-repositories.ts";
import { parseServiceFile } from "./config.ts";
import { webApp } from "../test-support/clerk.ts";

let directory: string;
let previousConfig: string | undefined;

function serviceFile(editorConnection: "local" | "ssh" = "local") {
  return {
    schemaVersion: 2,
    serviceName: "example-agent",
    machine: {
      id: "build-host",
      name: "Build Host",
      server: {
        publicUrl: "https://agents.example.com",
        apiKey: "api-secret",
        databaseUrl: "file:./state.sqlite",
      },
      ...(editorConnection === "ssh" ? { sshHost: "build-host.example" } : {}),
      acpx: {},
    },
    connections: {
      "linear-main": {
        provider: "linear",
        name: "Linear Main",
        apiKey: "linear-secret",
        agentUserId: "agent-user",
        machineId: "build-host",
        repositories: { example: {} },
        editors: [{}],
        webhook: {
          slug: "linear-main",
          secret: "webhook-secret",
        },
      },
      "linear-second": {
        provider: "linear",
        name: "Linear Second",
        apiKey: "linear-secret-2",
        agentUserId: "agent-user-2",
      },
    },
    repositories: {
      example: {
        name: "Example",
        root: "repository",
        worktreeRoot: "../worktrees",
      },
    },
  };
}

function repoConfigFile(): Record<string, unknown> {
  return {
    labels: {
      "example.kind": {
        labels: ["planning", "implementation"],
        exclusive: true,
        routerVisible: true,
      },
    },
    sessionDefaults: { labels: { "example.kind": ["planning"] } },
    workflows: {
      plan: {
        on: "issue.state-changed",
        when: [{ "issue.state": ["Planning"] }],
        skill: { skillset: "orchestrate", flags: [] },
        deliver: "start-session",
      },
    },
  };
}

/** Writes <root>/.remote-agent.config.json under the temp directory. */
function writeRepoConfig(rootRelative: string, value: unknown = repoConfigFile()) {
  const root = path.join(directory, rootRelative);
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, ".remote-agent.config.json"), JSON.stringify(value));
}

function writeConfig(value: unknown = serviceFile()) {
  const file = path.join(directory, "remote-agent.config.json");
  writeFileSync(file, JSON.stringify(value));
  process.env.REMOTE_AGENT_CONFIG = file;
  return file;
}

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "remote-agent-config-"));
  previousConfig = process.env.REMOTE_AGENT_CONFIG;
  delete process.env.REMOTE_AGENT_CONFIG;
});

afterEach(() => {
  if (previousConfig === undefined) delete process.env.REMOTE_AGENT_CONFIG;
  else process.env.REMOTE_AGENT_CONFIG = previousConfig;
  rmSync(directory, { recursive: true, force: true });
});

describe("readConfig", () => {
  test("omitted managed-turn limit stays unlimited while an owner-selected limit survives resolution", () => {
    writeConfig();
    expect(readConfig().maxConcurrentTurns).toBeUndefined();
    const selected = serviceFile();
    selected.machine.acpx = { maxConcurrentTurns: 5 };
    writeConfig(selected);
    expect(readConfig().maxConcurrentTurns).toBe(5);
    expect(parseServiceFile(selected).machine.acpx.maxConcurrentTurns).toBe(5);
  });

  test("the web app is off unless its sign-in is complete", () => {
    writeConfig(serviceFile());
    expect(readConfig().webApp).toBeUndefined();
    const read = (webApp: unknown) => {
      const value = serviceFile();
      writeConfig({ ...value, machine: { ...value.machine, server: { ...value.machine.server, webApp } } });
      return readConfig().webApp;
    };
    expect(read(webApp)).toEqual(webApp);
    const { origin, clerk } = webApp;
    for (const wrong of [
      {}, { origin }, { clerk }, { origin, clerk: { userId: clerk.userId } }, { origin, clerk: { jwtKey: clerk.jwtKey } },
      { origin, clerk: { ...clerk, userId: "" } }, { origin, clerk: { ...clerk, jwtKey: "sk_live_x" } }, { origin, clerk, extra: true },
      { origin: "*", clerk }, { origin: `${origin}/`, clerk }, { origin: "http://web.example.com", clerk },
    ]) expect(() => read(wrong)).toThrow("webApp");
  });

  test("removing the last allowed repository disables intake even after another repository is added", () => {
    const value = parseServiceFile(serviceFile());
    removeRepository(value, "example");
    expect(value.connections["linear-main"]!.repositories).toEqual({});
    value.repositories.second = { root: "second", worktreeRoot: "../worktrees", worktreeNaming: { "*": "{branch}" } };
    writeConfig(value);
    const config = readConfig();
    expect(config.webhooks["linear-main"]!.repositoryRouting).toEqual({});
    expect(() => routeWebhookRepository(config, "linear-main", { "linear.actorId": "owner" })).toThrow("did not match");
    expect(value.connections["linear-second"]!.repositories).toBe("*");
  });
  test("an explicit file resolves its own paths without changing the default connection", () => {
    const defaultFile = writeConfig();
    const second = path.join(directory, "second");
    mkdirSync(second);
    const secondFile = path.join(second, "remote-agent.config.json");
    writeFileSync(secondFile, JSON.stringify(serviceFile()));
    expect(readConfig(secondFile).repository.root).toBe(path.join(second, "repository"));
    expect(process.env.REMOTE_AGENT_CONFIG).toBe(defaultFile);
    expect(readConfig().repository.root).toBe(path.join(directory, "repository"));
  });

  test("loads all settings from one JSON file and derives neutral paths", () => {
    writeConfig();
    const config = readConfig();

    expect(config.serviceName).toBe("example-agent");
    expect(config.machine).toBe("build-host");
    expect(config.hosts[0]).toMatchObject({ label: "Build Host" });
    expect(config.publicUrl).toBe("https://agents.example.com");
    expect(config.linearApiKey).toBe("linear-secret");
    expect(Object.keys(config.connections)).toEqual(["linear-main", "linear-second"]);
    expect(config.activeConnectionId).toBe("linear-main");
    expect(config.repository.id).toBe("example");
    expect(config.repository.root).toBe(path.join(directory, "repository"));
    expect(config.repository.worktreeRoot).toBe(path.join(directory, "worktrees"));
    expect(config.databaseUrl).toBe(`file:${path.join(directory, "state.sqlite")}`);
  });

  test("requires settings formerly supplied by the environment", () => {
    const value = serviceFile();
    // @ts-expect-error exercising runtime validation
    delete value.machine.server.publicUrl;
    writeConfig(value);
    expect(() => readConfig()).toThrow("publicUrl");
  });

  test("derives editor links from the machine's SSH host", () => {
    writeConfig(serviceFile("local"));
    expect(readConfig().editors[0]).toMatchObject({ connection: "local", remoteHost: null });

    writeConfig(serviceFile("ssh"));
    expect(readConfig().editors[0]).toMatchObject({
      connection: "ssh",
      remoteHost: "build-host.example",
    });
  });

  test("rejects editors without an SSH link format on SSH machines", () => {
    const value: any = serviceFile("ssh");
    value.connections["linear-main"].editors = [{ name: "Other", scheme: "other" }];
    writeConfig(value);
    expect(() => readConfig()).toThrow("no SSH link format");
  });

  test("branch templates must keep the identifier and use portable keys", () => {
    writeConfig();
    const repo: any = repoConfigFile();
    repo.branchNaming = { "*": "agent/{title}" };
    writeRepoConfig("repository", repo);
    expect(() => readConfig()).toThrow("must contain {branch} or {issue}");

    repo.branchNaming = { "*": "{branch}", "linear-main": "{issue}" };
    writeRepoConfig("repository", repo);
    expect(() => readConfig()).toThrow("Invalid key in record");

    repo.branchNaming = { "*": "{branch}", "linear:cubic": "agent/{issue}-{title}" };
    writeRepoConfig("repository", repo);
    expect(readConfig().repository.branchNaming).toEqual({
      "*": "{branch}",
      "linear:cubic": "agent/{issue}-{title}",
    });
  });

  test("resolves workflow plan capture and rejects invalid combinations", () => {
    writeConfig();
    const repo: any = repoConfigFile();
    repo.workflows.plan.plan = { captureToIssue: true, thenState: "Planned" };
    writeRepoConfig("repository", repo);
    expect(readConfig().repository.workflows.plan!.plan).toEqual({
      captureToIssue: true,
      thenState: "Planned",
    });

    repo.workflows.plan.deliver = "message-session";
    writeRepoConfig("repository", repo);
    expect(() => readConfig()).toThrow("plan capture requires deliver: start-session");

    repo.workflows.plan.deliver = "start-session";
    repo.workflows.plan.providerId = "codex";
    writeRepoConfig("repository", repo);
    expect(() => readConfig()).toThrow("plan capture requires the claude provider");

    repo.workflows.plan.providerId = "delta";
    writeRepoConfig("repository", repo);
    expect(() => readConfig()).toThrow("delta has no plan mode");
  });

  test("configures Delta as a provider, but not as the session router", () => {
    const value: any = serviceFile();
    value.machine.acp = { providerId: "delta" };
    value.providers = { codex: {}, delta: { command: ["delta-acp", "--organization", "org"] } };
    writeConfig(value);
    expect(readConfig().acp.providerId).toBe("delta");
    expect(readConfig().acpxAgentCommands).toEqual({ delta: ["delta-acp", "--organization", "org"] });
    expect(readConfig().deltaTemplate).toBeUndefined();

    const template = { thread: "thread-1", email: "me@example.com" };
    value.providers.delta = { template };
    writeConfig(value);
    expect(readConfig().deltaTemplate).toEqual(template);
    value.providers.delta = { template: { thread: "thread-1" } };
    writeConfig(value);
    expect(() => readConfig()).toThrow();
    value.providers.delta = {};

    value.connections["linear-main"].router = { providerId: "delta" };
    writeConfig(value);
    expect(() => readConfig()).toThrow();
  });

  test("rejects the legacy fleet-shaped config with migration guidance", () => {
    const value: any = serviceFile();
    delete value.schemaVersion;
    writeConfig(value);
    expect(() => readConfig()).toThrow("schemaVersion 2 is required");
  });

  test("keeps label groups repository-specific", () => {
    const value: any = serviceFile();
    value.repositories.second = {
      ...value.repositories.example,
      root: "second",
      worktreeRoot: "../second-worktrees",
    };
    writeConfig(value);
    writeRepoConfig("repository");
    writeRepoConfig("second", {
      labels: {
        "example.kind": {
          labels: ["review"],
          exclusive: false,
          routerVisible: false,
        },
      },
      sessionDefaults: { labels: { "example.kind": ["review"] } },
    });
    const config = readConfig();
    expect(config.repositories.example.labels["example.kind"]?.labels).toEqual([
      "planning",
      "implementation",
    ]);
    expect(config.repositories.second.labels["example.kind"]?.labels).toEqual([
      "review",
    ]);
  });

  test("rejects routing outside a webhook repository allowlist", () => {
    const value: any = serviceFile();
    value.connections["linear-main"].repositories = {
      missing: { when: [{ "linear.teamId": ["team"] }] },
    };
    writeConfig(value);
    expect(() => readConfig()).toThrow("unknown repository");
  });

  test("routes one webhook across repositories with OR/AND/value semantics", () => {
    const value: any = serviceFile();
    value.repositories.second = {
      ...value.repositories.example,
      root: "second",
      worktreeRoot: "../second-worktrees",
    };
    value.connections["linear-main"].repositories = {
      example: {
        when: [
          {
            "linear.teamId": ["team-product"],
            "linear.projectId": ["project-one", "project-two"],
          },
          { "linear.teamId": ["team-platform"] },
        ],
      },
      second: { when: [{ "linear.teamId": ["team-second"] }] },
    };
    writeConfig(value);
    const config = readConfig();

    expect(routeWebhookRepository(config, "linear-main", {
      "linear.teamId": "team-product",
      "linear.projectId": "project-two",
    }).id).toBe("example");
    expect(routeWebhookRepository(config, "linear-main", {
      "linear.teamId": "team-platform",
    }).id).toBe("example");
    expect(routeWebhookRepository(config, "linear-main", {
      "linear.teamId": "team-second",
    }).id).toBe("second");
  });

  test("rejects ambiguous repository routing", () => {
    const value: any = serviceFile();
    value.repositories.second = {
      ...value.repositories.example,
      root: "second",
      worktreeRoot: "../second-worktrees",
    };
    value.connections["linear-main"].repositories = {
      example: { when: [{ "linear.teamId": ["shared"] }] },
      second: { when: [{ "linear.teamId": ["shared"] }] },
    };
    writeConfig(value);
    const config = readConfig();
    expect(() => routeWebhookRepository(config, "linear-main", {
      "linear.teamId": "shared",
    })).toThrow("matched multiple repositories");
  });

  test("allows unconditional targets alongside conditional ones", () => {
    const value: any = serviceFile();
    value.repositories.second = {
      ...value.repositories.example,
      root: "second",
      worktreeRoot: "../second-worktrees",
    };
    value.connections["linear-main"].repositories.second = {
      when: [{ "linear.teamId": ["team-second"] }],
    };
    writeConfig(value);
    const config = readConfig();
    expect(routeWebhookRepository(config, "linear-main", {
      "linear.teamId": "team-other",
    }).id).toBe("example");
    expect(() => routeWebhookRepository(config, "linear-main", {
      "linear.teamId": "team-second",
    })).toThrow("matched multiple repositories");
  });

  test("keeps multiple Linear connection credentials independent", () => {
    writeConfig();
    const config = readConfig();
    expect(config.connections["linear-main"]).toMatchObject({ apiKey: "linear-secret" });
    expect(config.connections["linear-second"]).toMatchObject({ apiKey: "linear-secret-2" });
    expect(config.connections["linear-main"]).not.toHaveProperty("agentTeamKey");
  });
});
