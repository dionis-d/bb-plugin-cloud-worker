import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { createPlugin } from "../server.ts";
import type { CodexExecInput, CodexRunner } from "../src/codex.ts";
import type { GitInspector } from "../src/git.ts";

const PACKAGE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

function makeGitInspector(
  overrides: Partial<Awaited<ReturnType<GitInspector>>> = {},
): GitInspector {
  return async () => ({
    repoRoot: "C:/repos/demo",
    commit: "a1b2c3d4e5f6",
    pushedToRemote: true,
    dirty: false,
    ...overrides,
  });
}

function makeFakeTerminalSession(id = "term_1") {
  return {
    id,
    title: "cloud test",
    hostId: "host_1",
    threadId: "thr_parent",
    environmentId: "env_1",
    initialCwd: "C:\\repos\\demo",
    cols: 120,
    rows: 32,
    status: "running" as const,
    exitCode: null,
    closeReason: null,
    createdAt: 1,
    updatedAt: 1,
    lastUserInputAt: null,
  };
}

function makeFakeEnvironment(overrides: Record<string, unknown> = {}) {
  return {
    id: "env_1",
    projectId: "proj_1",
    hostId: "host_1",
    path: "C:\\repos\\demo",
    name: "demo",
    status: "ready" as const,
    statusMessage: null,
    isGitRepo: true,
    isWorktree: false,
    managed: false,
    branchName: "main",
    baseBranch: "main",
    defaultBranch: "main",
    mergeBaseBranch: null,
    heldBy: null,
    hostLifecycle: "active" as const,
    lifecycle: { phase: "active" as const, retireAt: null, teardown: null },
    additionalPaths: [],
    environmentProviderId: null,
    environmentProviderInstanceKey: null,
    environmentProviderSelection: null,
    workspaceProvisionType: "unmanaged" as const,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("cloud-worker plugin", () => {
  it("passes public SDK only scan with zero violations", () => {
    const scan = experimental_scanPublicSdkOnly(PACKAGE_ROOT, {
      allow: [/^vitest\/config$/],
    });
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });

  it("reads live settings updates in config and rejects invalid settings", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
    });
    await createPlugin()(bb);

    const initial = await harness.behavior.runCli(["config", "--json"]);
    expect(initial.exitCode).toBe(0);
    expect(JSON.parse(initial.stdout)).toEqual({
      defaultBackend: "claude",
      standardModel: "sonnet",
      standardEffort: "medium",
      heavyModel: "opus",
      heavyEffort: "high",
      relayModel: "claude-haiku-5-5",
      relayEffort: "medium",
      codexStandardModel: "gpt-6.2-sol",
      codexStandardEffort: "medium",
      codexHeavyModel: "gpt-6.3-astra",
      codexHeavyEffort: "high",
      codexEnvId: "",
      pollIntervalSeconds: 90,
      timeoutMinutes: 60,
      extraRules: "",
    });

    await harness.behavior.setSettings({
      defaultBackend: "codex",
      standardModel: "sonnet[1m]",
      heavyEffort: "xhigh",
      codexEnvId: "env_team-1",
      pollIntervalSeconds: 45,
      extraRules: "- Run vitest before pushing.",
    });

    const updated = await harness.behavior.runCli(["config", "--json"]);
    expect(updated.exitCode).toBe(0);
    expect(JSON.parse(updated.stdout)).toMatchObject({
      defaultBackend: "codex",
      standardModel: "sonnet[1m]",
      heavyEffort: "xhigh",
      codexEnvId: "env_team-1",
      pollIntervalSeconds: 45,
      extraRules: "- Run vitest before pushing.",
    });

    await expect(
      harness.behavior.setSettings({ standardModel: "bad model name" }),
    ).rejects.toThrow();
    await expect(
      harness.behavior.setSettings({ codexEnvId: "bad env id" }),
    ).rejects.toThrow();
    await expect(
      harness.behavior.setSettings({ defaultBackend: "invalid" }),
    ).rejects.toThrow();
    await expect(
      harness.behavior.setSettings({ pollIntervalSeconds: 5 }),
    ).rejects.toThrow();
    await expect(
      harness.behavior.setSettings({ timeoutMinutes: 500 }),
    ).rejects.toThrow();
    await expect(
      harness.behavior.setSettings({ extraRules: "x".repeat(4097) }),
    ).rejects.toThrow();

    await harness.lifecycle.dispose();
  });

  it("previews resolved task and command in start --dry-run without terminal or KV writes", async () => {
    const parentThread = makeThreadResponse({
      id: "thr_parent",
      projectId: "proj_1",
      environmentId: "env_1",
    });
    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
      settings: { extraRules: "- Keep commits atomic." },
      sdk: {
        threads: { get: async () => parentThread },
        environments: { get: async () => makeFakeEnvironment() },
        files: {
          read: async () => ({
            path: "C:\\repos\\demo\\task.md",
            content: "Run lint and unit tests.",
            contentEncoding: "utf8" as const,
            sha256: "abc",
            sizeBytes: 24,
          }),
        },
      },
    });

    await createPlugin({
      git: makeGitInspector({ dirty: true }),
      platform: "win32",
      tempDir: () => "C:\\temp",
    })(bb);

    const res = await harness.behavior.runCli(
      [
        "start",
        "--task-file",
        "task.md",
        "--name",
        "lint-gate",
        "--branch",
        "feat/lint-gate",
        "--tier",
        "heavy",
        "--dry-run",
        "--json",
      ],
      { cwd: "C:\\repos\\demo", threadId: "thr_parent" },
    );

    expect(res.exitCode).toBe(0);
    const body = JSON.parse(res.stdout);
    expect(body).toMatchObject({
      dryRun: true,
      cwd: "C:\\repos\\demo",
      commit: "a1b2c3d4e5f6",
      dirty: true,
      tier: "heavy",
      model: "opus",
      effort: "high",
      branch: "feat/lint-gate",
    });
    expect(body.command).toContain(
      "claude --model 'opus' --effort 'high' --cloud (Get-Content -Raw -LiteralPath 'C:\\temp\\bb-cloud-worker-task.md') --name 'lint-gate'",
    );
    expect(body.task).toContain("Work on the branch feat/lint-gate.");
    expect(body.task).toContain("- Keep commits atomic.");
    expect(body.task).toContain("\n\nTask:\nRun lint and unit tests.");

    expect(harness.inspection.sdk.callsTo("terminals.create")).toHaveLength(0);
    expect(harness.inspection.sdk.callsTo("files.write")).toHaveLength(0);

    const listRes = await harness.behavior.runCli(["list", "--json"]);
    expect(JSON.parse(listRes.stdout)).toEqual({ runs: [] });

    await harness.lifecycle.dispose();
  });

  it("rejects start when neither or both of --branch and --read-only are given", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "cloud-worker" });
    await createPlugin({ git: makeGitInspector() })(bb);

    const neither = await harness.behavior.runCli(
      ["start", "--task-file", "t.md", "--name", "x", "--json"],
      { cwd: "/repo" },
    );
    expect(neither.exitCode).toBe(1);

    const both = await harness.behavior.runCli(
      [
        "start",
        "--task-file",
        "t.md",
        "--name",
        "x",
        "--branch",
        "feat/x",
        "--read-only",
        "--json",
      ],
      { cwd: "/repo" },
    );
    expect(both.exitCode).toBe(1);

    await harness.lifecycle.dispose();
  });

  it("starts a cloud session, closes terminal and removes temp file, and records run for list", async () => {
    const writtenFiles = new Map<string, string>();
    const removedFiles: string[] = [];
    const terminalInputs: string[] = [];
    let pollCount = 0;

    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
      sdk: {
        system: {
          config: async () =>
            ({ primaryHostId: "host_primary" }) as Awaited<
              ReturnType<typeof bb.sdk.system.config>
            >,
        },
        files: {
          read: async () => ({
            path: "/repos/demo/task.md",
            content: "Run full test suite.",
            contentEncoding: "utf8" as const,
            sha256: "abc",
            sizeBytes: 20,
          }),
          write: async (args) => {
            writtenFiles.set(args.path, args.content);
            return { outcome: "written" as const, sha256: "def", sizeBytes: args.content.length };
          },
          remove: async (args) => {
            removedFiles.push(args.path);
            return { removed: true };
          },
        },
        terminals: {
          create: async () => makeFakeTerminalSession("term_42"),
          input: async (args) => {
            terminalInputs.push(
              Buffer.from(args.dataBase64, "base64").toString("utf8"),
            );
            return makeFakeTerminalSession("term_42");
          },
          output: async () => {
            pollCount += 1;
            const text =
              pollCount < 2
                ? "Starting cloud session..."
                : "\x1b[32mCreated cloud session: api-checks\x1b[0m\r\nView: https://claude.ai/code/session_01RealRun\r\nResume with: claude --teleport session_01RealRun\r\n";
            return {
              chunks: [
                { seq: pollCount, dataBase64: Buffer.from(text, "utf8").toString("base64") },
              ],
              closeReason: null,
              exitCode: null,
              nextSeq: pollCount + 1,
              status: "running" as const,
              truncated: false,
            };
          },
          close: async () => makeFakeTerminalSession("term_42"),
        },
      },
    });

    await createPlugin({
      git: makeGitInspector({ repoRoot: "/repos/demo", commit: "deadbeef01" }),
      platform: "linux",
      tempDir: () => "/tmp",
      sleep: async () => {},
      now: () => new Date("2026-12-30T22:00:00.000Z"),
    })(bb);

    const startRes = await harness.behavior.runCli(
      [
        "start",
        "--task-file",
        "/repos/demo/task.md",
        "--name",
        "api-checks",
        "--read-only",
        "--model",
        "sonnet",
        "--effort",
        "low",
        "--json",
      ],
      { cwd: "/repos/demo" },
    );

    expect(startRes.exitCode).toBe(0);
    const created = JSON.parse(startRes.stdout);
    expect(created).toMatchObject({
      sessionId: "session_01RealRun",
      url: "https://claude.ai/code/session_01RealRun",
      name: "api-checks",
      repoPath: "/repos/demo",
      commit: "deadbeef01",
      branch: null,
      tier: "standard",
      model: "sonnet",
      effort: "low",
      startedAt: "2026-12-30T22:00:00.000Z",
    });

    expect(writtenFiles.size).toBe(1);
    const [tempPath, tempContent] = [...writtenFiles.entries()][0]!;
    expect(tempPath.startsWith("/tmp/bb-cloud-worker-")).toBe(true);
    expect(tempContent).toContain("This is a read-only task.");
    expect(removedFiles).toEqual([tempPath]);

    expect(terminalInputs).toHaveLength(1);
    expect(terminalInputs[0]).toContain(
      `cd '/repos/demo' && claude --model 'sonnet' --effort 'low' --cloud "$(cat '${tempPath}')" --name 'api-checks'\r`,
    );

    const closeCalls = harness.inspection.sdk.callsTo("terminals.close");
    expect(closeCalls).toHaveLength(1);
    expect(closeCalls[0]?.[0]).toEqual({
      terminalId: "term_42",
      mode: "force",
    });

    const listRes = await harness.behavior.runCli(["list", "--json"]);
    expect(listRes.exitCode).toBe(0);
    expect(JSON.parse(listRes.stdout)).toEqual({
      runs: [
        {
          source: "cli",
          sessionId: "session_01RealRun",
          backend: "claude",
          url: "https://claude.ai/code/session_01RealRun",
          envId: null,
          name: "api-checks",
          repoPath: "/repos/demo",
          commit: "deadbeef01",
          branch: null,
          tier: "standard",
          model: "sonnet",
          effort: "low",
          parentThreadId: null,
          relayThreadId: null,
          startedAt: "2026-12-30T22:00:00.000Z",
        },
      ],
    });

    await harness.lifecycle.dispose();
  });

  it("aborts immediately on interactive trust prompt and still cleans up terminal and temp file", async () => {
    const removedFiles: string[] = [];
    const outputSpy = vi.fn(async () => ({
      chunks: [
        {
          seq: 1,
          dataBase64: Buffer.from("Do you trust this folder?\n❯ 1. Yes\n", "utf8").toString(
            "base64",
          ),
        },
      ],
      closeReason: null,
      exitCode: null,
      nextSeq: 2,
      status: "running" as const,
      truncated: false,
    }));

    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
      sdk: {
        system: {
          config: async () =>
            ({ primaryHostId: "host_primary" }) as Awaited<
              ReturnType<typeof bb.sdk.system.config>
            >,
        },
        files: {
          read: async () => ({
            path: "/repos/demo/task.md",
            content: "Check types.",
            contentEncoding: "utf8" as const,
            sha256: "abc",
            sizeBytes: 12,
          }),
          write: async (args) => ({
            outcome: "written" as const,
            sha256: "def",
            sizeBytes: args.content.length,
          }),
          remove: async (args) => {
            removedFiles.push(args.path);
            return { removed: true };
          },
        },
        terminals: {
          create: async () => makeFakeTerminalSession("term_prompt"),
          input: async () => makeFakeTerminalSession("term_prompt"),
          output: outputSpy,
          close: async () => makeFakeTerminalSession("term_prompt"),
        },
      },
    });

    await createPlugin({
      git: makeGitInspector({ repoRoot: "/repos/demo" }),
      platform: "linux",
      tempDir: () => "/tmp",
      sleep: async () => {},
      pollAttempts: 10,
    })(bb);

    const res = await harness.behavior.runCli(
      [
        "start",
        "--task-file",
        "/repos/demo/task.md",
        "--name",
        "trust-test",
        "--read-only",
        "--json",
      ],
      { cwd: "/repos/demo" },
    );

    expect(res.exitCode).toBe(1);
    const envelope = JSON.parse(res.stdout);
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe("interactive_prompt");

    expect(outputSpy).toHaveBeenCalledTimes(1);
    expect(harness.inspection.sdk.callsTo("terminals.input")).toHaveLength(1);
    expect(harness.inspection.sdk.callsTo("terminals.close")).toHaveLength(1);
    expect(harness.inspection.sdk.callsTo("terminals.close")[0]?.[0]).toEqual({
      terminalId: "term_prompt",
      mode: "force",
    });
    expect(removedFiles).toHaveLength(1);

    await harness.lifecycle.dispose();
  });

  it("supports spawn --dry-run and real spawn with expected claude-code relay arguments", async () => {
    const parentThread = makeThreadResponse({
      id: "thr_coord",
      projectId: "proj_main",
      environmentId: "env_main",
    });
    const spawnedThread = makeThreadResponse({
      id: "thr_relay_99",
      projectId: "proj_main",
      environmentId: "env_main",
      parentThreadId: "thr_coord",
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
      settings: {
        relayModel: "claude-haiku-5-5",
        relayEffort: "low",
        pollIntervalSeconds: 60,
        timeoutMinutes: 45,
      },
      sdk: {
        threads: {
          get: async () => parentThread,
          spawn: async () => spawnedThread,
        },
        environments: {
          get: async () => makeFakeEnvironment({ id: "env_main", path: "C:\\repos\\proj" }),
        },
      },
    });

    await createPlugin()(bb);

    const dryRes = await harness.behavior.runCli(
      [
        "spawn",
        "--task-file",
        "C:\\temp\\task.md",
        "--name",
        "heavy-audit",
        "--branch",
        "feat/audit",
        "--tier",
        "heavy",
        "--timeout",
        "30",
        "--dry-run",
        "--json",
      ],
      { threadId: "thr_coord" },
    );

    expect(dryRes.exitCode).toBe(0);
    const dryBody = JSON.parse(dryRes.stdout);
    expect(dryBody).toMatchObject({
      dryRun: true,
      tier: "heavy",
      model: "opus",
      effort: "high",
      branch: "feat/audit",
      pollIntervalSeconds: 60,
      timeoutMinutes: 30,
    });
    expect(dryBody.spawn).toMatchObject({
      projectId: "proj_main",
      environment: { type: "reuse", environmentId: "env_main" },
      providerId: "claude-code",
      model: "claude-haiku-5-5",
      reasoningLevel: "low",
      permissionMode: "auto",
      parentThreadId: "thr_coord",
      visibility: "visible",
      title: "Cloud relay: heavy-audit",
    });
    expect(harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);

    const realRes = await harness.behavior.runCli(
      [
        "spawn",
        "--task-file",
        "C:\\temp\\task.md",
        "--name",
        "heavy-audit",
        "--branch",
        "feat/audit",
        "--tier",
        "heavy",
        "--timeout",
        "30",
        "--json",
      ],
      { threadId: "thr_coord" },
    );

    expect(realRes.exitCode).toBe(0);
    expect(JSON.parse(realRes.stdout)).toMatchObject({
      threadId: "thr_relay_99",
      relayThreadId: "thr_relay_99",
      providerId: "claude-code",
      parentThreadId: "thr_coord",
      title: "Cloud relay: heavy-audit",
      tier: "heavy",
      model: "opus",
      effort: "high",
      relayModel: "claude-haiku-5-5",
      relayEffort: "low",
      branch: "feat/audit",
      pollIntervalSeconds: 60,
      timeoutMinutes: 30,
    });

    const spawnCalls = harness.inspection.sdk.callsTo("threads.spawn");
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.[0]).toMatchObject({
      projectId: "proj_main",
      environment: { type: "reuse", environmentId: "env_main" },
      providerId: "claude-code",
      model: "claude-haiku-5-5",
      reasoningLevel: "low",
      permissionMode: "auto",
      parentThreadId: "thr_coord",
      visibility: "visible",
      title: "Cloud relay: heavy-audit",
      origin: "plugin",
      originPluginId: "cloud-worker",
    });

    await harness.lifecycle.dispose();
  });

  it("refuses unpushed commits before opening a terminal", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
      sdk: {
        system: {
          config: async () =>
            ({ primaryHostId: "host_primary" }) as Awaited<
              ReturnType<typeof bb.sdk.system.config>
            >,
        },
        files: {
          read: async () => ({
            path: "/repos/demo/task.md",
            content: "Run checks.",
            contentEncoding: "utf8" as const,
            sha256: "abc",
            sizeBytes: 11,
          }),
        },
      },
    });

    await createPlugin({
      git: makeGitInspector({ pushedToRemote: false }),
      platform: "linux",
    })(bb);

    const res = await harness.behavior.runCli(
      [
        "start",
        "--task-file",
        "/repos/demo/task.md",
        "--name",
        "unpushed-test",
        "--read-only",
        "--json",
      ],
      { cwd: "/repos/demo" },
    );

    expect(res.exitCode).toBe(1);
    expect(JSON.parse(res.stdout).error.code).toBe("unpushed_commit");
    expect(harness.inspection.sdk.callsTo("terminals.create")).toHaveLength(0);

    await harness.lifecycle.dispose();
  });

  it("cleans up terminal and temp file when start is aborted via signal", async () => {
    const removedFiles: string[] = [];
    const controller = new AbortController();

    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
      sdk: {
        system: {
          config: async () =>
            ({ primaryHostId: "host_primary" }) as Awaited<
              ReturnType<typeof bb.sdk.system.config>
            >,
        },
        files: {
          read: async () => ({
            path: "/repos/demo/task.md",
            content: "Long run.",
            contentEncoding: "utf8" as const,
            sha256: "abc",
            sizeBytes: 9,
          }),
          write: async (args) => ({
            outcome: "written" as const,
            sha256: "def",
            sizeBytes: args.content.length,
          }),
          remove: async (args) => {
            removedFiles.push(args.path);
            return { removed: true };
          },
        },
        terminals: {
          create: async () => makeFakeTerminalSession("term_abort"),
          input: async () => makeFakeTerminalSession("term_abort"),
          output: async () => ({
            chunks: [],
            closeReason: null,
            exitCode: null,
            nextSeq: 1,
            status: "running" as const,
            truncated: false,
          }),
          close: async () => makeFakeTerminalSession("term_abort"),
        },
      },
    });

    await createPlugin({
      git: makeGitInspector({ repoRoot: "/repos/demo" }),
      platform: "linux",
      tempDir: () => "/tmp",
      sleep: async () => {
        controller.abort();
        throw new Error("aborted");
      },
    })(bb);

    const res = await harness.behavior.runCli(
      [
        "start",
        "--task-file",
        "/repos/demo/task.md",
        "--name",
        "abort-test",
        "--read-only",
        "--json",
      ],
      { cwd: "/repos/demo", signal: controller.signal },
    );

    expect(res.exitCode).toBe(1);
    expect(JSON.parse(res.stdout).error.code).toBe("aborted");
    expect(harness.inspection.sdk.callsTo("terminals.close")).toHaveLength(1);
    expect(harness.inspection.sdk.callsTo("terminals.close")[0]?.[0]).toEqual({
      terminalId: "term_abort",
      mode: "force",
    });
    expect(removedFiles).toHaveLength(1);

    await harness.lifecycle.dispose();
  });

  it("records both parentThreadId and relayThreadId when start runs inside a cloud-worker relay thread", async () => {
    const relayThread = makeThreadResponse({
      id: "thr_relay_7",
      projectId: "proj_main",
      environmentId: "env_main",
      parentThreadId: "thr_coord",
      originPluginId: "cloud-worker",
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
      sdk: {
        threads: { get: async () => relayThread },
        environments: { get: async () => makeFakeEnvironment({ id: "env_main", hostId: "host_1" }) },
        files: {
          read: async () => ({
            path: "/repos/demo/task.md",
            content: "Run lint.",
            contentEncoding: "utf8" as const,
            sha256: "abc",
            sizeBytes: 9,
          }),
          write: async (args) => ({
            outcome: "written" as const,
            sha256: "def",
            sizeBytes: args.content.length,
          }),
          remove: async () => ({ removed: true }),
        },
        terminals: {
          create: async () => makeFakeTerminalSession("term_relay"),
          input: async () => makeFakeTerminalSession("term_relay"),
          output: async () => ({
            chunks: [
              {
                seq: 1,
                dataBase64: Buffer.from(
                  "Created cloud session: relayed\nView: https://claude.ai/code/session_01Relayed\n",
                  "utf8",
                ).toString("base64"),
              },
            ],
            closeReason: null,
            exitCode: null,
            nextSeq: 2,
            status: "running" as const,
            truncated: false,
          }),
          close: async () => makeFakeTerminalSession("term_relay"),
        },
      },
    });

    await createPlugin({
      git: makeGitInspector({ repoRoot: "/repos/demo", commit: "cafebabe" }),
      platform: "linux",
      tempDir: () => "/tmp",
      sleep: async () => {},
      now: () => new Date("2026-12-30T22:15:00.000Z"),
    })(bb);

    const res = await harness.behavior.runCli(
      [
        "start",
        "--task-file",
        "/repos/demo/task.md",
        "--name",
        "relayed",
        "--read-only",
        "--json",
      ],
      { cwd: "/repos/demo", threadId: "thr_relay_7" },
    );

    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({
      sessionId: "session_01Relayed",
      parentThreadId: "thr_coord",
      relayThreadId: "thr_relay_7",
    });

    const listRes = await harness.behavior.runCli(["list", "--json"]);
    expect(JSON.parse(listRes.stdout).runs[0]).toMatchObject({
      sessionId: "session_01Relayed",
      parentThreadId: "thr_coord",
      relayThreadId: "thr_relay_7",
    });

    await harness.lifecycle.dispose();
  });

  it("resolves a relative --task-file in spawn against the caller working directory", async () => {
    const parentThread = makeThreadResponse({
      id: "thr_coord",
      projectId: "proj_main",
      environmentId: "env_main",
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
      sdk: {
        threads: { get: async () => parentThread },
        environments: {
          get: async () =>
            makeFakeEnvironment({ id: "env_main", path: "/repos/proj" }),
        },
      },
    });

    await createPlugin({ platform: "linux" })(bb);

    const res = await harness.behavior.runCli(
      [
        "spawn",
        "--task-file",
        "tasks/gate.md",
        "--name",
        "rel-task",
        "--read-only",
        "--dry-run",
        "--json",
      ],
      { cwd: "/tmp/storage", threadId: "thr_coord" },
    );

    expect(res.exitCode).toBe(0);
    const body = JSON.parse(res.stdout);
    expect(body.spawn.prompt).toContain("--task-file /tmp/storage/tasks/gate.md");

    await harness.lifecycle.dispose();
  });

  it("supports start --backend codex for dry-run, real run, error handling, and rejects --env on claude", async () => {
    const codexCalls: CodexExecInput[] = [];
    const codexRunner: CodexRunner = async (input) => {
      codexCalls.push(input);
      return {
        stdout: [
          JSON.stringify({
            type: "thread.started",
            thread_id: "550e8400-e29b-41d4-a716-446655440000",
          }),
          JSON.stringify({ type: "turn.started" }),
          JSON.stringify({
            type: "item.completed",
            item: {
              id: "m1",
              type: "agent_message",
              text: "Pushed feat/codex-check and all tests passed.",
              phase: "final_answer",
            },
          }),
          JSON.stringify({ type: "turn.completed", usage: {} }),
        ].join("\n"),
        stderr: "",
        exitCode: 0,
      };
    };

    const relayThread = makeThreadResponse({
      id: "thr_codex_relay",
      projectId: "proj_main",
      environmentId: "env_main",
      parentThreadId: "thr_coord",
      originPluginId: "cloud-worker",
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
      settings: {
        codexEnvId: "env_from_settings",
      },
      sdk: {
        threads: { get: async () => relayThread },
        environments: {
          get: async () => makeFakeEnvironment({ id: "env_main", hostId: "host_1" }),
        },
        files: {
          read: async () => ({
            path: "/repos/demo/task.md",
            content: "Run test suite on Codex Cloud.",
            contentEncoding: "utf8" as const,
            sha256: "abc",
            sizeBytes: 30,
          }),
        },
      },
    });

    await createPlugin({
      git: makeGitInspector({
        repoRoot: "/repos/demo",
        commit: "fedcba987654",
        dirty: true,
      }),
      codex: codexRunner,
      platform: "linux",
      now: () => new Date("2026-12-31T10:00:00.000Z"),
    })(bb);

    const claudeWithEnv = await harness.behavior.runCli(
      [
        "start",
        "--backend",
        "claude",
        "--env",
        "env_bad",
        "--task-file",
        "/repos/demo/task.md",
        "--name",
        "bad-env",
        "--read-only",
        "--json",
      ],
      { cwd: "/repos/demo", threadId: "thr_codex_relay" },
    );
    expect(claudeWithEnv.exitCode).toBe(1);
    const claudeEnvErr = JSON.parse(claudeWithEnv.stdout);
    expect(claudeEnvErr.error.code).toBe("invalid_value");
    expect(claudeEnvErr.error.message).toContain(
      "--env is only supported with --backend codex",
    );

    const dryRes = await harness.behavior.runCli(
      [
        "start",
        "--backend",
        "codex",
        "--task-file",
        "/repos/demo/task.md",
        "--name",
        "codex-dry",
        "--branch",
        "feat/codex-check",
        "--tier",
        "heavy",
        "--dry-run",
        "--json",
      ],
      { cwd: "/repos/demo", threadId: "thr_codex_relay" },
    );
    expect(dryRes.exitCode).toBe(0);
    const dryBody = JSON.parse(dryRes.stdout);
    expect(dryBody).toMatchObject({
      dryRun: true,
      backend: "codex",
      cwd: "/repos/demo",
      commit: "fedcba987654",
      dirty: true,
      tier: "heavy",
      model: "gpt-6.3-astra",
      effort: "high",
      envId: "env_from_settings",
      branch: "feat/codex-check",
      args: [
        "exec",
        "--cloud",
        "--model",
        "gpt-6.3-astra",
        "--effort",
        "high",
        "--env",
        "env_from_settings",
        "--json",
        "-C",
        "/repos/demo",
        "-",
      ],
    });
    expect(dryBody.task).toContain("origin's default branch");
    expect(dryBody.task).toContain("commit fedcba987654");
    expect(codexCalls).toHaveLength(0);
    expect(harness.inspection.sdk.callsTo("terminals.create")).toHaveLength(0);

    const realRes = await harness.behavior.runCli(
      [
        "start",
        "--backend",
        "codex",
        "--env",
        "env_override",
        "--task-file",
        "/repos/demo/task.md",
        "--name",
        "codex-real",
        "--branch",
        "feat/codex-check",
        "--json",
      ],
      { cwd: "/repos/demo", threadId: "thr_codex_relay" },
    );
    expect(realRes.exitCode).toBe(0);
    const realBody = JSON.parse(realRes.stdout);
    expect(realBody).toEqual({
      sessionId: "550e8400-e29b-41d4-a716-446655440000",
      backend: "codex",
      url: null,
      envId: "env_override",
      name: "codex-real",
      repoPath: "/repos/demo",
      commit: "fedcba987654",
      branch: "feat/codex-check",
      tier: "standard",
      model: "gpt-6.2-sol",
      effort: "medium",
      parentThreadId: "thr_coord",
      relayThreadId: "thr_codex_relay",
      startedAt: "2026-12-31T10:00:00.000Z",
      finalMessage: "Pushed feat/codex-check and all tests passed.",
      turnCompleted: true,
      uncommittedChangesNotSent: true,
    });

    expect(codexCalls).toHaveLength(1);
    expect(codexCalls[0]?.args).toEqual([
      "exec",
      "--cloud",
      "--model",
      "gpt-6.2-sol",
      "--effort",
      "medium",
      "--env",
      "env_override",
      "--json",
      "-C",
      "/repos/demo",
      "-",
    ]);
    expect(codexCalls[0]?.stdinText).toContain("Run test suite on Codex Cloud.");
    expect(codexCalls[0]?.timeoutMs).toBe(60 * 60_000);

    await harness.lifecycle.dispose();
  });

  it("reports codex failures and missing session ids cleanly on start --backend codex", async () => {
    let mode: "fail_exit" | "missing_session" | "timeout" = "fail_exit";
    const codexRunner: CodexRunner = async () => {
      if (mode === "timeout") {
        const err = new Error("Codex execution timed out after 60s");
        err.name = "TimeoutError";
        throw err;
      }
      if (mode === "missing_session") {
        return {
          stdout: JSON.stringify({ type: "turn.completed" }),
          stderr: "",
          exitCode: 0,
        };
      }
      return {
        stdout: JSON.stringify({
          type: "turn.failed",
          error: { message: "Quota exhausted" },
        }),
        stderr: "codex failed",
        exitCode: 1,
      };
    };

    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
      sdk: {
        system: {
          config: async () =>
            ({ primaryHostId: "host_primary" }) as Awaited<
              ReturnType<typeof bb.sdk.system.config>
            >,
        },
        files: {
          read: async () => ({
            path: "/repos/demo/task.md",
            content: "Check build.",
            contentEncoding: "utf8" as const,
            sha256: "abc",
            sizeBytes: 12,
          }),
        },
      },
    });

    await createPlugin({
      git: makeGitInspector({ repoRoot: "/repos/demo" }),
      codex: codexRunner,
      platform: "linux",
    })(bb);

    const failRes = await harness.behavior.runCli(
      [
        "start",
        "--backend",
        "codex",
        "--task-file",
        "/repos/demo/task.md",
        "--name",
        "err-run",
        "--read-only",
        "--json",
      ],
      { cwd: "/repos/demo" },
    );
    expect(failRes.exitCode).toBe(1);
    expect(JSON.parse(failRes.stdout).error.code).toBe("codex_failed");
    expect(JSON.parse(failRes.stdout).error.message).toContain("Quota exhausted");

    mode = "missing_session";
    const missingRes = await harness.behavior.runCli(
      [
        "start",
        "--backend",
        "codex",
        "--task-file",
        "/repos/demo/task.md",
        "--name",
        "missing-id",
        "--read-only",
        "--json",
      ],
      { cwd: "/repos/demo" },
    );
    expect(missingRes.exitCode).toBe(1);
    expect(JSON.parse(missingRes.stdout).error.code).toBe("session_not_created");

    mode = "timeout";
    const timeoutRes = await harness.behavior.runCli(
      [
        "start",
        "--backend",
        "codex",
        "--task-file",
        "/repos/demo/task.md",
        "--name",
        "timeout-run",
        "--read-only",
        "--json",
      ],
      { cwd: "/repos/demo" },
    );
    expect(timeoutRes.exitCode).toBe(1);
    expect(JSON.parse(timeoutRes.stdout).error.code).toBe("timeout");

    await harness.lifecycle.dispose();
  });

  it("registers the native codex-cloud provider and derives provider options from settings", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
      settings: {
        codexEnvId: "env_team",
        timeoutMinutes: 90,
        extraRules: "- Keep commits small.",
      },
    });
    await createPlugin()(bb);

    expect(harness.inspection.registrations.providerRegistrations).toHaveLength(
      1,
    );
    const provider = harness.inspection.registrations.providerRegistrations[0]!;
    expect(provider).toMatchObject({
      id: "codex-cloud",
      displayName: "Codex Cloud",
      family: "codex",
      icon: "Cloud",
      experimental_visibility: "installed",
      experimental_bridgeOptions: {
        defaultModel: "gpt-6.2-sol",
        defaultEffort: "medium",
        extraModels: ["gpt-6.3-astra"],
      },
      maintenance: { health: true, usage: false, installation: false },
      capabilities: {
        supportsServiceTier: false,
        supportsNativeUserQuestion: false,
        fork: "none",
        supportsManualCompaction: false,
        supportsThreadArchive: false,
        supportsThreadRename: false,
        permissionModes: ["full"],
        reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
      },
      composerActions: [],
      models: {
        scope: "host",
      },
    });
    expect(provider.models.fallback?.map((m) => m.id)).toEqual([
      "gpt-6.2-sol",
      "gpt-6.3-astra",
      "gpt-6.2-astra",
      "gpt-6.1-terra",
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-6-luna",
    ]);

    const derived = provider.deriveProviderOptions?.({
      threadId: "thr_1",
      projectId: "proj_1",
      model: "gpt-6.2-sol",
      permissionMode: "full",
      settings: {
        codexEnvId: "env_team",
        timeoutMinutes: 90,
        extraRules: "- Keep commits small.",
      },
    });
    expect(derived).toEqual({
      codexEnvId: "env_team",
      timeoutMinutes: 90,
      extraRules: "- Keep commits small.",
    });

    await harness.lifecycle.dispose();
  });

  it("spawns native codex-cloud threads directly and rejects unpushed commits or mismatched --env", async () => {
    const parentThread = makeThreadResponse({
      id: "thr_coord",
      projectId: "proj_main",
      environmentId: "env_main",
    });
    const spawnedThread = makeThreadResponse({
      id: "thr_codex_native",
      projectId: "proj_main",
      environmentId: "env_main",
      parentThreadId: "thr_coord",
    });

    let pushed = true;
    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
      settings: {
        codexEnvId: "env_configured",
        extraRules: "- Report check totals.",
      },
      sdk: {
        threads: {
          get: async () => parentThread,
          spawn: async () => spawnedThread,
          listRunning: async () => [],
        },
        environments: {
          get: async () =>
            makeFakeEnvironment({
              id: "env_main",
              hostId: "host_1",
              path: "/repos/proj",
            }),
        },
        files: {
          read: async () => ({
            path: "/tmp/task.md",
            content: "Run typecheck and unit tests.",
            contentEncoding: "utf8" as const,
            sha256: "abc",
            sizeBytes: 29,
          }),
        },
        plugins: {
          callRpc: async () => ({
            globalLimit: 6,
            hosts: [{ id: "host_1", name: "MainPC", effectiveLimit: 4 }],
          }),
        },
      },
    });

    await createPlugin({
      git: async () => ({
        repoRoot: "/repos/proj",
        commit: "abc123def456",
        pushedToRemote: pushed,
        dirty: false,
      }),
      platform: "linux",
    })(bb);

    const mismatchedEnvRes = await harness.behavior.runCli(
      [
        "spawn",
        "--backend",
        "codex",
        "--env",
        "env_other",
        "--task-file",
        "/tmp/task.md",
        "--name",
        "codex-gate",
        "--read-only",
        "--json",
      ],
      { cwd: "/repos/proj", threadId: "thr_coord" },
    );
    expect(mismatchedEnvRes.exitCode).toBe(1);
    const mismatchErr = JSON.parse(mismatchedEnvRes.stdout);
    expect(mismatchErr.error.code).toBe("invalid_value");
    expect(mismatchErr.error.hint).toContain("bb cloud-worker start --backend codex --env");

    pushed = false;
    const unpushedRes = await harness.behavior.runCli(
      [
        "spawn",
        "--backend",
        "codex",
        "--task-file",
        "/tmp/task.md",
        "--name",
        "codex-unpushed",
        "--read-only",
        "--json",
      ],
      { cwd: "/repos/proj", threadId: "thr_coord" },
    );
    expect(unpushedRes.exitCode).toBe(1);
    expect(JSON.parse(unpushedRes.stdout).error.code).toBe("unpushed_commit");
    expect(harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);

    pushed = true;
    const codexSpawnRes = await harness.behavior.runCli(
      [
        "spawn",
        "--backend",
        "codex",
        "--env",
        "env_configured",
        "--task-file",
        "/tmp/task.md",
        "--name",
        "codex-gate",
        "--branch",
        "feat/codex-native",
        "--tier",
        "heavy",
        "--json",
      ],
      { cwd: "/repos/proj", threadId: "thr_coord" },
    );
    expect(codexSpawnRes.exitCode).toBe(0);
    expect(JSON.parse(codexSpawnRes.stdout)).toEqual({
      threadId: "thr_codex_native",
      relayThreadId: null,
      providerId: "codex-cloud",
      parentThreadId: "thr_coord",
      title: "Codex Cloud: codex-gate",
      backend: "codex",
      envId: "env_configured",
      tier: "heavy",
      model: "gpt-6.3-astra",
      effort: "high",
      branch: "feat/codex-native",
      commit: "abc123def456",
    });

    const spawnCall = harness.inspection.sdk.callsTo("threads.spawn")[0]?.[0] as
      | { prompt?: string }
      | undefined;
    expect(spawnCall).toMatchObject({
      projectId: "proj_main",
      environment: { type: "reuse", environmentId: "env_main" },
      providerId: "codex-cloud",
      model: "gpt-6.3-astra",
      reasoningLevel: "high",
      permissionMode: "full",
      parentThreadId: "thr_coord",
      visibility: "visible",
      title: "Codex Cloud: codex-gate",
    });
    expect(spawnCall?.prompt).toContain("Rules from the coordinator.");
    expect(spawnCall?.prompt).toContain("origin/feat/codex-native");
    expect(spawnCall?.prompt).toContain("commit abc123def456");
    expect(spawnCall?.prompt).toContain("- Report check totals.");
    expect(spawnCall?.prompt).toContain("Run typecheck and unit tests.");

    await harness.lifecycle.dispose();
  });

  it("enforces pre-flight concurrency limits in spawn and degrades gracefully when concurrency-limit RPC fails", async () => {
    const parentThread = makeThreadResponse({
      id: "thr_coord",
      projectId: "proj_main",
      environmentId: "env_main",
    });
    const spawnedThread = makeThreadResponse({
      id: "thr_spawned",
      projectId: "proj_main",
      environmentId: "env_main",
      parentThreadId: "thr_coord",
    });

    let running: { id: string; hostId: string | null }[] = [
      { id: "thr_a", hostId: "host_1" },
      { id: "thr_b", hostId: "host_2" },
    ];
    let rpcMode: "global_full" | "host_full" | "under_limit" | "rpc_error" =
      "global_full";

    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
      sdk: {
        threads: {
          get: async () => parentThread,
          spawn: async () => spawnedThread,
          listRunning: async () => running,
        },
        environments: {
          get: async () =>
            makeFakeEnvironment({
              id: "env_main",
              hostId: "host_1",
              path: "/repos/proj",
            }),
        },
        plugins: {
          callRpc: async () => {
            if (rpcMode === "rpc_error") {
              throw new Error("plugin concurrency-limit is disabled");
            }
            if (rpcMode === "global_full") {
              return {
                globalLimit: 2,
                hosts: [{ id: "host_1", name: "MainPC", effectiveLimit: 8 }],
              };
            }
            if (rpcMode === "host_full") {
              return {
                globalLimit: null,
                hosts: [{ id: "host_1", name: "MainPC", effectiveLimit: 2 }],
              };
            }
            return {
              globalLimit: 6,
              hosts: [{ id: "host_1", name: "MainPC", effectiveLimit: 4 }],
            };
          },
        },
      },
    });

    await createPlugin({ platform: "linux" })(bb);

    const globalBlocked = await harness.behavior.runCli(
      [
        "spawn",
        "--backend",
        "claude",
        "--task-file",
        "/tmp/task.md",
        "--name",
        "blocked-global",
        "--read-only",
        "--json",
      ],
      { cwd: "/repos/proj", threadId: "thr_coord" },
    );
    expect(globalBlocked.exitCode).toBe(1);
    const globalErr = JSON.parse(globalBlocked.stdout);
    expect(globalErr.error.code).toBe("concurrency_limit_reached");
    expect(globalErr.error.message).toContain("2 of 2");
    expect(globalErr.error.hint).toContain("bb concurrency-limit global 3");
    expect(harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);

    rpcMode = "host_full";
    running = [
      { id: "thr_a", hostId: "host_1" },
      { id: "thr_b", hostId: "host_1" },
    ];
    const hostBlocked = await harness.behavior.runCli(
      [
        "spawn",
        "--backend",
        "claude",
        "--task-file",
        "/tmp/task.md",
        "--name",
        "blocked-host",
        "--read-only",
        "--json",
      ],
      { cwd: "/repos/proj", threadId: "thr_coord" },
    );
    expect(hostBlocked.exitCode).toBe(1);
    const hostErr = JSON.parse(hostBlocked.stdout);
    expect(hostErr.error.code).toBe("concurrency_limit_reached");
    expect(hostErr.error.message).toContain("MainPC");
    expect(hostErr.error.hint).toContain("bb concurrency-limit host host_1 3");
    expect(harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);

    rpcMode = "under_limit";
    const allowed = await harness.behavior.runCli(
      [
        "spawn",
        "--backend",
        "claude",
        "--task-file",
        "/tmp/task.md",
        "--name",
        "allowed-run",
        "--read-only",
        "--json",
      ],
      { cwd: "/repos/proj", threadId: "thr_coord" },
    );
    expect(allowed.exitCode).toBe(0);
    expect(harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);

    rpcMode = "rpc_error";
    const degraded = await harness.behavior.runCli(
      [
        "spawn",
        "--backend",
        "claude",
        "--task-file",
        "/tmp/task.md",
        "--name",
        "degraded-run",
        "--read-only",
        "--json",
      ],
      { cwd: "/repos/proj", threadId: "thr_coord" },
    );
    expect(degraded.exitCode).toBe(0);
    expect(harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(2);

    await harness.lifecycle.dispose();
  });

  it("supports resume with --message, --message-file, --dry-run, and returns Claude hint error", async () => {
    const codexCalls: CodexExecInput[] = [];
    const codexRunner: CodexRunner = async (input) => {
      codexCalls.push(input);
      return {
        stdout: [
          JSON.stringify({
            type: "thread.started",
            thread_id: "550e8400-e29b-41d4-a716-446655440000",
          }),
          JSON.stringify({
            type: "item.completed",
            item: {
              id: "m2",
              type: "agent_message",
              text: "Re-ran lint after fix: 0 errors.",
              phase: "final_answer",
            },
          }),
          JSON.stringify({ type: "turn.completed" }),
        ].join("\n"),
        stderr: "",
        exitCode: 0,
      };
    };

    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
      sdk: {
        system: {
          config: async () =>
            ({ primaryHostId: "host_primary" }) as Awaited<
              ReturnType<typeof bb.sdk.system.config>
            >,
        },
        files: {
          read: async () => ({
            path: "/repos/demo/followup.md",
            content: "Please also run npm run typecheck.",
            contentEncoding: "utf8" as const,
            sha256: "abc",
            sizeBytes: 34,
          }),
        },
      },
    });

    await createPlugin({
      codex: codexRunner,
      platform: "linux",
    })(bb);

    const claudeRes = await harness.behavior.runCli(
      [
        "resume",
        "--backend",
        "claude",
        "--session",
        "session_01AbC",
        "--message",
        "Continue please",
        "--json",
      ],
      { cwd: "/repos/demo" },
    );
    expect(claudeRes.exitCode).toBe(1);
    const claudeErr = JSON.parse(claudeRes.stdout);
    expect(claudeErr.error.code).toBe("unsupported_backend");
    expect(claudeErr.error.hint).toContain(
      'claude -p "<message>" --cloud session_01AbC < /dev/null',
    );

    const dryRes = await harness.behavior.runCli(
      [
        "resume",
        "--session",
        "550e8400-e29b-41d4-a716-446655440000",
        "--message",
        "Fix lint warning",
        "--model",
        "gpt-6.3-astra",
        "--effort",
        "high",
        "--dry-run",
        "--json",
      ],
      { cwd: "/repos/demo" },
    );
    expect(dryRes.exitCode).toBe(0);
    expect(JSON.parse(dryRes.stdout)).toEqual({
      dryRun: true,
      sessionId: "550e8400-e29b-41d4-a716-446655440000",
      backend: "codex",
      cwd: "/repos/demo",
      args: [
        "exec",
        "resume",
        "--cloud",
        "--model",
        "gpt-6.3-astra",
        "--effort",
        "high",
        "--json",
        "550e8400-e29b-41d4-a716-446655440000",
        "-",
      ],
      message: "Fix lint warning",
    });
    expect(codexCalls).toHaveLength(0);

    const msgRes = await harness.behavior.runCli(
      [
        "resume",
        "--session",
        "550e8400-e29b-41d4-a716-446655440000",
        "--message",
        "Fix lint warning",
        "--json",
      ],
      { cwd: "/repos/demo" },
    );
    expect(msgRes.exitCode).toBe(0);
    expect(JSON.parse(msgRes.stdout)).toEqual({
      sessionId: "550e8400-e29b-41d4-a716-446655440000",
      backend: "codex",
      finalMessage: "Re-ran lint after fix: 0 errors.",
      turnCompleted: true,
    });
    expect(codexCalls[0]?.stdinText).toBe("Fix lint warning");

    const fileRes = await harness.behavior.runCli(
      [
        "resume",
        "--session",
        "550e8400-e29b-41d4-a716-446655440000",
        "--message-file",
        "followup.md",
        "--json",
      ],
      { cwd: "/repos/demo" },
    );
    expect(fileRes.exitCode).toBe(0);
    expect(codexCalls[1]?.stdinText).toBe("Please also run npm run typecheck.");

    await harness.lifecycle.dispose();
  });

  it("filters recorded runs in list --backend including legacy runs stored without backend", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
      sdk: {
        system: {
          config: async () =>
            ({ primaryHostId: "host_primary" }) as Awaited<
              ReturnType<typeof bb.sdk.system.config>
            >,
        },
        files: {
          read: async () => ({
            path: "/repos/demo/task.md",
            content: "Check tests.",
            contentEncoding: "utf8" as const,
            sha256: "abc",
            sizeBytes: 12,
          }),
        },
      },
    });

    await createPlugin({
      git: makeGitInspector({ repoRoot: "/repos/demo" }),
      codex: async () => ({
        stdout: [
          JSON.stringify({ type: "thread.started", thread_id: "codex_1" }),
          JSON.stringify({
            type: "item.completed",
            item: { id: "m1", type: "agent_message", text: "Done", phase: "final_answer" },
          }),
          JSON.stringify({ type: "turn.completed" }),
        ].join("\n"),
        stderr: "",
        exitCode: 0,
      }),
      platform: "linux",
      now: () => new Date("2026-12-31T12:00:00.000Z"),
    })(bb);

    await bb.storage.kv.set("run:session_old_claude", {
      sessionId: "session_old_claude",
      url: "https://claude.ai/code/session_old_claude",
      name: "old-claude",
      repoPath: "/repos/demo",
      commit: "111111",
      branch: null,
      tier: "standard",
      model: "sonnet",
      effort: "medium",
      parentThreadId: null,
      relayThreadId: null,
      startedAt: "2026-12-30T12:00:00.000Z",
    });

    const startRes = await harness.behavior.runCli(
      [
        "start",
        "--backend",
        "codex",
        "--task-file",
        "/repos/demo/task.md",
        "--name",
        "codex-run",
        "--read-only",
        "--json",
      ],
      { cwd: "/repos/demo" },
    );
    expect(startRes.exitCode).toBe(0);

    const codexList = await harness.behavior.runCli([
      "list",
      "--backend",
      "codex",
      "--json",
    ]);
    expect(codexList.exitCode).toBe(0);
    expect(JSON.parse(codexList.stdout).runs.map((r: { sessionId: string }) => r.sessionId)).toEqual([
      "codex_1",
    ]);

    const claudeList = await harness.behavior.runCli([
      "list",
      "--backend",
      "claude",
      "--json",
    ]);
    expect(claudeList.exitCode).toBe(0);
    expect(JSON.parse(claudeList.stdout).runs.map((r: { sessionId: string }) => r.sessionId)).toEqual([
      "session_old_claude",
    ]);

    const textList = await harness.behavior.runCli(["list"]);
    expect(textList.exitCode).toBe(0);
    expect(textList.stdout).toContain("codex  codex_1");
    expect(textList.stdout).toContain("claude  session_old_claude");

    await harness.lifecycle.dispose();
  });

  it("re-registers codex-cloud on settings.onChange with dynamic default model, effort, and custom slug", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
    });
    await createPlugin()(bb);

    await harness.behavior.setSettings({
      codexStandardModel: "gpt-6.4-custom",
      codexStandardEffort: "xhigh",
      codexHeavyModel: "gpt-6.5-heavy",
    });

    expect(harness.inspection.registrations.providerRegistrations).toHaveLength(
      1,
    );
    const updated = harness.inspection.registrations.providerRegistrations[0]!;
    expect(updated.experimental_visibility).toBe("installed");
    expect(updated.experimental_bridgeOptions).toEqual({
      defaultModel: "gpt-6.4-custom",
      defaultEffort: "xhigh",
      extraModels: ["gpt-6.5-heavy"],
    });
    expect(
      updated.models.fallback?.filter((m) => m.isDefault).map((m) => ({
        id: m.id,
        defaultReasoningEffort: m.defaultReasoningEffort,
      })),
    ).toEqual([
      {
        id: "gpt-6.4-custom",
        defaultReasoningEffort: "xhigh",
      },
    ]);
    expect(updated.models.fallback?.map((m) => m.id)).toContain("gpt-6.5-heavy");

    await harness.lifecycle.dispose();
  });

  it("reports local CLI, provider, settings, and concurrency readiness via status", async () => {
    const parentThread = makeThreadResponse({
      id: "thr_status",
      projectId: "proj_main",
      environmentId: "env_main",
    });

    let healthy = true;
    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
      settings: {
        defaultBackend: "codex",
        codexEnvId: "env_prod",
      },
      sdk: {
        threads: {
          get: async () => parentThread,
          listRunning: async () => [
            { id: "thr_a", hostId: "host_1" },
            { id: "thr_b", hostId: "host_2" },
          ],
        },
        environments: {
          get: async () =>
            makeFakeEnvironment({ id: "env_main", hostId: "host_1" }),
        },
        plugins: {
          callRpc: async () => {
            if (!healthy) {
              throw new Error("concurrency-limit unavailable");
            }
            return {
              globalLimit: 6,
              hosts: [{ id: "host_1", name: "MainPC", effectiveLimit: 4 }],
            };
          },
        },
      },
    });

    await createPlugin({
      probeCliStatus: async () =>
        healthy
          ? {
              claude: {
                installed: true,
                version: "2.1.10",
                statusMessage: "2.1.10 (Claude Code)",
              },
              codex: {
                installed: true,
                authenticated: true,
                status: "ready",
                version: "0.42.0",
                planLabel: "ChatGPT",
                statusMessage: "Logged in using ChatGPT",
              },
            }
          : {
              claude: {
                installed: false,
                version: null,
                statusMessage: "Claude CLI was not found on PATH.",
              },
              codex: {
                installed: true,
                authenticated: false,
                status: "unauthenticated",
                version: "0.42.0",
                planLabel: null,
                statusMessage: "Not logged in. Run `codex login`.",
              },
            },
    })(bb);

    const healthyJson = await harness.behavior.runCli(["status", "--json"], {
      threadId: "thr_status",
    });
    expect(healthyJson.exitCode).toBe(0);
    expect(JSON.parse(healthyJson.stdout)).toEqual({
      settings: {
        defaultBackend: "codex",
        codexEnvId: "env_prod",
        claudeStandard: { model: "sonnet", effort: "medium" },
        claudeHeavy: { model: "opus", effort: "high" },
        codexStandard: { model: "gpt-6.2-sol", effort: "medium" },
        codexHeavy: { model: "gpt-6.3-astra", effort: "high" },
      },
      codexCloudProvider: {
        id: "codex-cloud",
        visibility: "installed",
      },
      cli: {
        claude: {
          installed: true,
          version: "2.1.10",
          statusMessage: "2.1.10 (Claude Code)",
        },
        codex: {
          installed: true,
          authenticated: true,
          status: "ready",
          version: "0.42.0",
          planLabel: "ChatGPT",
          statusMessage: "Logged in using ChatGPT",
        },
      },
      concurrency: {
        running: 2,
        globalLimit: 6,
        hostId: "host_1",
        hostName: "MainPC",
        runningOnHost: 1,
        effectiveLimit: 4,
        availableSlots: 3,
      },
    });

    const healthyText = await harness.behavior.runCli(["status"], {
      threadId: "thr_status",
    });
    expect(healthyText.exitCode).toBe(0);
    expect(healthyText.stdout).toContain("Default backend: codex");
    expect(healthyText.stdout).toContain("Provider: codex-cloud (visibility: installed)");
    expect(healthyText.stdout).toContain("Claude CLI: installed (2.1.10)");
    expect(healthyText.stdout).toContain("Codex CLI: ready v0.42.0 ChatGPT");
    expect(healthyText.stdout).toContain("available=3");

    healthy = false;
    const degradedJson = await harness.behavior.runCli(["status", "--json"], {
      threadId: "thr_status",
    });
    expect(degradedJson.exitCode).toBe(0);
    const degraded = JSON.parse(degradedJson.stdout);
    expect(degraded.cli.claude.installed).toBe(false);
    expect(degraded.cli.codex.status).toBe("unauthenticated");
    expect(degraded.concurrency).toBeNull();

    const degradedText = await harness.behavior.runCli(["status"], {
      threadId: "thr_status",
    });
    expect(degradedText.exitCode).toBe(0);
    expect(degradedText.stdout).toContain("Claude CLI: not installed");
    expect(degradedText.stdout).toContain("Codex CLI: unauthenticated");
    expect(degradedText.stdout).toContain("Concurrency: unavailable");

    await harness.lifecycle.dispose();
  });

  it("merges KV CLI runs and native codex-cloud threads newest first in list and filters by backend", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
      sdk: {
        threads: {
          list: async () => [
            {
              id: "thr_native_newest",
              providerId: "codex-cloud",
              status: "active",
              title: "Codex Cloud: api-tests",
              titleFallback: null,
              createdAt: Date.parse("2026-12-31T15:00:00.000Z"),
              deletedAt: null,
              parentThreadId: "thr_parent",
              environmentPath: "/repos/demo",
              environmentBranchName: "feat/api",
            },
            {
              id: "thr_claude_ignored",
              providerId: "claude-code",
              status: "idle",
              title: "Regular Claude thread",
              titleFallback: null,
              createdAt: Date.parse("2026-12-31T16:00:00.000Z"),
              deletedAt: null,
              parentThreadId: null,
              environmentPath: "/repos/demo",
              environmentBranchName: "main",
            },
            {
              id: "thr_native_deleted",
              providerId: "codex-cloud",
              status: "idle",
              title: "Deleted Codex thread",
              titleFallback: null,
              createdAt: Date.parse("2026-12-31T16:30:00.000Z"),
              deletedAt: Date.parse("2026-12-31T16:35:00.000Z"),
              parentThreadId: null,
              environmentPath: "/repos/demo",
              environmentBranchName: null,
            },
          ],
        },
      },
    });

    await createPlugin()(bb);

    await bb.storage.kv.set("run:session_claude_mid", {
      sessionId: "session_claude_mid",
      backend: "claude",
      url: "https://claude.ai/code/session_claude_mid",
      envId: null,
      name: "claude-mid",
      repoPath: "/repos/demo",
      commit: "111111",
      branch: "feat/mid",
      tier: "standard",
      model: "sonnet",
      effort: "medium",
      parentThreadId: null,
      relayThreadId: null,
      startedAt: "2026-12-31T14:00:00.000Z",
    });
    await bb.storage.kv.set("run:codex_cli_oldest", {
      sessionId: "codex_cli_oldest",
      backend: "codex",
      url: null,
      envId: null,
      name: "codex-cli",
      repoPath: "/repos/demo",
      commit: "222222",
      branch: null,
      tier: "heavy",
      model: "gpt-6.3-astra",
      effort: "high",
      parentThreadId: null,
      relayThreadId: null,
      startedAt: "2026-12-31T13:00:00.000Z",
    });

    const allRes = await harness.behavior.runCli(["list", "--json"]);
    expect(allRes.exitCode).toBe(0);
    const allRuns = JSON.parse(allRes.stdout).runs;
    expect(allRuns.map((r: { sessionId: string; source: string }) => [r.sessionId, r.source])).toEqual([
      ["thr_native_newest", "provider"],
      ["session_claude_mid", "cli"],
      ["codex_cli_oldest", "cli"],
    ]);
    expect(allRuns[0]).toMatchObject({
      source: "provider",
      backend: "codex",
      threadId: "thr_native_newest",
      status: "active",
      name: "Codex Cloud: api-tests",
      startedAt: "2026-12-31T15:00:00.000Z",
    });

    const limited = await harness.behavior.runCli(["list", "--limit", "2", "--json"]);
    expect(
      JSON.parse(limited.stdout).runs.map((r: { sessionId: string }) => r.sessionId),
    ).toEqual(["thr_native_newest", "session_claude_mid"]);

    const claudeOnly = await harness.behavior.runCli([
      "list",
      "--backend",
      "claude",
      "--json",
    ]);
    expect(
      JSON.parse(claudeOnly.stdout).runs.map((r: { sessionId: string }) => r.sessionId),
    ).toEqual(["session_claude_mid"]);

    const codexOnly = await harness.behavior.runCli([
      "list",
      "--backend",
      "codex",
      "--json",
    ]);
    expect(
      JSON.parse(codexOnly.stdout).runs.map((r: { sessionId: string; source: string }) => [
        r.sessionId,
        r.source,
      ]),
    ).toEqual([
      ["thr_native_newest", "provider"],
      ["codex_cli_oldest", "cli"],
    ]);

    const textRes = await harness.behavior.runCli(["list"]);
    expect(textRes.exitCode).toBe(0);
    expect(textRes.stdout).toContain(
      "2026-12-31T15:00:00.000Z  codex-cloud  thr_native_newest  [active]  Codex Cloud: api-tests  feat/api",
    );
    expect(textRes.stdout).toContain("claude  session_claude_mid");
    expect(textRes.stdout).toContain("codex  codex_cli_oldest");

    await harness.lifecycle.dispose();
  });

  it("paginates threads.list across pages to find native codex-cloud threads", async () => {
    const seenOffsets: number[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "cloud-worker",
      sdk: {
        threads: {
          list: async (args) => {
            const offset = args.offset ?? 0;
            seenOffsets.push(offset);
            if (offset === 0) {
              return Array.from({ length: 200 }, (_, index) => ({
                id: `thr_other_${index}`,
                providerId: "claude-code",
                status: "idle",
                title: `Other ${index}`,
                titleFallback: null,
                createdAt: Date.parse("2026-12-31T10:00:00.000Z"),
                deletedAt: null,
                parentThreadId: null,
                environmentPath: "/repos/other",
                environmentBranchName: null,
              }));
            }
            return [
              {
                id: "thr_codex_page2",
                providerId: "codex-cloud",
                status: "idle",
                title: "Codex Cloud: page2",
                titleFallback: null,
                createdAt: Date.parse("2026-12-31T17:00:00.000Z"),
                deletedAt: null,
                parentThreadId: null,
                environmentPath: "/repos/demo",
                environmentBranchName: "main",
              },
            ];
          },
        },
      },
    });

    await createPlugin()(bb);

    const res = await harness.behavior.runCli(["list", "--json"]);
    expect(res.exitCode).toBe(0);
    expect(seenOffsets).toEqual([0, 200]);
    expect(JSON.parse(res.stdout).runs).toEqual([
      expect.objectContaining({
        source: "provider",
        threadId: "thr_codex_page2",
        name: "Codex Cloud: page2",
      }),
    ]);

    await harness.lifecycle.dispose();
  });
});
