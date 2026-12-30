import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { createPlugin } from "../server.ts";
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
      standardModel: "sonnet",
      standardEffort: "medium",
      heavyModel: "opus",
      heavyEffort: "high",
      relayModel: "claude-haiku-5-5",
      relayEffort: "medium",
      pollIntervalSeconds: 90,
      timeoutMinutes: 60,
      extraRules: "",
    });

    await harness.behavior.setSettings({
      standardModel: "sonnet[1m]",
      heavyEffort: "xhigh",
      pollIntervalSeconds: 45,
      extraRules: "- Run vitest before pushing.",
    });

    const updated = await harness.behavior.runCli(["config", "--json"]);
    expect(updated.exitCode).toBe(0);
    expect(JSON.parse(updated.stdout)).toMatchObject({
      standardModel: "sonnet[1m]",
      heavyEffort: "xhigh",
      pollIntervalSeconds: 45,
      extraRules: "- Run vitest before pushing.",
    });

    await expect(
      harness.behavior.setSettings({ standardModel: "bad model name" }),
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
          sessionId: "session_01RealRun",
          url: "https://claude.ai/code/session_01RealRun",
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
      relayThreadId: "thr_relay_99",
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
});
