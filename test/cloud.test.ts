import { describe, expect, it } from "vitest";
import {
  DEFAULT_CLOUD_WORKER_SETTINGS,
  MAX_TASK_DOCUMENT_CHARS,
  buildCloudCommand,
  buildCodexExecArgs,
  buildCodexResumeArgs,
  buildPollSchedule,
  buildRelayPrompt,
  buildTaskDocument,
  classifyCodexError,
  evaluateConcurrencyLimit,
  isInteractivePrompt,
  parseCloudSessionOutput,
  parseCodexJsonlOutput,
  resolveExecution,
  validateBackend,
  validateBranch,
  validateEffort,
  validateEnvId,
  validateModel,
  validateSessionId,
  validateSessionName,
  type CloudRun,
} from "../src/cloud.ts";
import { createCodexRunner, resolveCodexCommand } from "../src/codex.ts";
import {
  CODEX_CLOUD_FALLBACK_MODELS,
  CODEX_CLOUD_MODELS,
  buildCodexCloudFallbackModels,
  buildCodexCloudModels,
} from "../src/codex-models.ts";
import { createGitInspector } from "../src/git.ts";
import { getRun, listRuns, runKey, saveRun, type RunKvStore } from "../src/runs.ts";

function createMemoryKv(): RunKvStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async get<T>(key: string): Promise<T | undefined> {
      return data.get(key) as T | undefined;
    },
    async set(key: string, value: unknown): Promise<void> {
      data.set(key, structuredClone(value));
    },
    async list(prefix = ""): Promise<string[]> {
      return [...data.keys()].filter((key) => key.startsWith(prefix));
    },
  };
}

function makeRun(overrides: Partial<CloudRun> = {}): CloudRun {
  return {
    sessionId: "session_01AbC",
    backend: "claude",
    url: "https://claude.ai/code/session_01AbC",
    envId: null,
    name: "unit-tests",
    repoPath: "/repo",
    commit: "abcdef1234567890",
    branch: "feat/tests",
    tier: "standard",
    model: "sonnet",
    effort: "medium",
    parentThreadId: "thr_parent",
    relayThreadId: null,
    startedAt: "2026-12-30T20:00:00.000Z",
    ...overrides,
  };
}

describe("resolveExecution", () => {
  it("defaults to standard tier settings on default backend", () => {
    expect(resolveExecution(DEFAULT_CLOUD_WORKER_SETTINGS)).toEqual({
      backend: "claude",
      tier: "standard",
      model: "sonnet",
      effort: "medium",
      envId: null,
    });
  });

  it("uses heavy tier defaults when tier is heavy", () => {
    expect(
      resolveExecution(DEFAULT_CLOUD_WORKER_SETTINGS, { tier: "heavy" }),
    ).toEqual({
      backend: "claude",
      tier: "heavy",
      model: "opus",
      effort: "high",
      envId: null,
    });
  });

  it("allows explicit model and effort overrides on top of tier defaults", () => {
    expect(
      resolveExecution(DEFAULT_CLOUD_WORKER_SETTINGS, {
        tier: "standard",
        model: "opus[1m]",
        effort: "xhigh",
      }),
    ).toEqual({
      backend: "claude",
      tier: "standard",
      model: "opus[1m]",
      effort: "xhigh",
      envId: null,
    });
  });

  it("rejects non-empty --env override on claude backend", () => {
    expect(() =>
      resolveExecution(DEFAULT_CLOUD_WORKER_SETTINGS, {
        backend: "claude",
        envId: "env_123",
      }),
    ).toThrow("--env is only supported with --backend codex");
  });

  it("resolves codex standard/heavy defaults and envId precedence", () => {
    expect(
      resolveExecution(DEFAULT_CLOUD_WORKER_SETTINGS, { backend: "codex" }),
    ).toEqual({
      backend: "codex",
      tier: "standard",
      model: "gpt-6.2-sol",
      effort: "medium",
      envId: null,
    });

    expect(
      resolveExecution(
        {
          ...DEFAULT_CLOUD_WORKER_SETTINGS,
          defaultBackend: "codex",
          codexEnvId: "env_default",
        },
        { tier: "heavy" },
      ),
    ).toEqual({
      backend: "codex",
      tier: "heavy",
      model: "gpt-6.3-astra",
      effort: "high",
      envId: "env_default",
    });

    expect(
      resolveExecution(
        {
          ...DEFAULT_CLOUD_WORKER_SETTINGS,
          codexEnvId: "env_default",
        },
        { backend: "codex", envId: "env_override" },
      ),
    ).toEqual({
      backend: "codex",
      tier: "standard",
      model: "gpt-6.2-sol",
      effort: "medium",
      envId: "env_override",
    });
  });
});

describe("boundary validators", () => {
  it("validates backends, env ids, and session ids", () => {
    expect(validateBackend("claude")).toBe("claude");
    expect(validateBackend("codex")).toBe("codex");
    expect(() => validateBackend("other")).toThrow();

    expect(validateEnvId("")).toBe("");
    expect(validateEnvId("env_prod.1-a")).toBe("env_prod.1-a");
    expect(() => validateEnvId("bad env")).toThrow();
    expect(() => validateEnvId("env/1")).toThrow();

    expect(validateSessionId("550e8400-e29b-41d4-a716-446655440000")).toBe(
      "550e8400-e29b-41d4-a716-446655440000",
    );
    expect(validateSessionId("session_01AbC")).toBe("session_01AbC");
    expect(() => validateSessionId("")).toThrow();
    expect(() => validateSessionId("bad id")).toThrow();
    expect(() => validateSessionId("../escape")).toThrow();
  });
  it("validates session names", () => {
    expect(validateSessionName("fix-api_1")).toBe("fix-api_1");
    expect(() => validateSessionName("bad name")).toThrow();
    expect(() => validateSessionName("bad/name")).toThrow();
    expect(() => validateSessionName("")).toThrow();
  });

  it("validates branches and rejects protected or unsafe names", () => {
    expect(validateBranch("feat/cloud-worker_1.0")).toBe("feat/cloud-worker_1.0");
    expect(() => validateBranch("main")).toThrow();
    expect(() => validateBranch("master")).toThrow();
    expect(() => validateBranch("MAIN")).toThrow();
    expect(() => validateBranch("feat..bad")).toThrow();
    expect(() => validateBranch("-leading-dash")).toThrow();
    expect(() => validateBranch("/leading-slash")).toThrow();
    expect(() => validateBranch("trailing-slash/")).toThrow();
    expect(() => validateBranch("a//b")).toThrow();
    expect(() => validateBranch("feat bad")).toThrow();
  });

  it("validates models and effort levels", () => {
    expect(validateModel("sonnet")).toBe("sonnet");
    expect(validateModel("opus[1m]")).toBe("opus[1m]");
    expect(validateModel("claude-haiku-5-5")).toBe("claude-haiku-5-5");
    expect(() => validateModel("bad model")).toThrow();
    expect(() => validateModel("sonnet;rm")).toThrow();

    expect(validateEffort("low")).toBe("low");
    expect(validateEffort("max")).toBe("max");
    expect(() => validateEffort("turbo")).toThrow();
  });
});

describe("buildTaskDocument", () => {
  it("prepends branch safety rules and extra rules before the task body", () => {
    const doc = buildTaskDocument({
      mode: { kind: "branch", branch: "feat/cloud-plugin" },
      taskBody: "Run npm test and fix failures.",
      extraRules: "- Keep diffs under 200 lines.",
    });

    expect(doc).toContain("Work on the branch feat/cloud-plugin.");
    expect(doc).toContain("Never push to master, main or any other branch.");
    expect(doc).toContain("Never force-push.");
    expect(doc).toContain("Do not open, merge or close a pull request.");
    expect(doc).toContain("Do not run a release or a deployment.");
    expect(doc).toContain("Do not print values of environment variables or secrets.");
    expect(doc).toContain("Never skip Git hooks or other hooks.");
    expect(doc).toContain("- Keep diffs under 200 lines.");
    expect(doc).toContain("\n\nTask:\nRun npm test and fix failures.");
  });

  it("prepends read-only rules when mode is read-only", () => {
    const doc = buildTaskDocument({
      mode: { kind: "read-only" },
      taskBody: "Run typecheck.",
      extraRules: "   ",
    });

    expect(doc).toContain("This is a read-only task.");
    expect(doc).not.toContain("Work on the branch");
    expect(doc).toContain("\n\nTask:\nRun typecheck.");
  });

  it("rejects empty task bodies and documents over 30,000 characters", () => {
    expect(() =>
      buildTaskDocument({ mode: { kind: "read-only" }, taskBody: "  \n " }),
    ).toThrow();

    expect(() =>
      buildTaskDocument({
        mode: { kind: "read-only" },
        taskBody: "a".repeat(MAX_TASK_DOCUMENT_CHARS),
      }),
    ).toThrow(/30000/);
  });

  it("adds Codex default-branch fetch/checkout instructions for branch and read-only modes", () => {
    const branchDoc = buildTaskDocument({
      backend: "codex",
      commit: "abc1234",
      mode: { kind: "branch", branch: "feat/codex-cloud" },
      taskBody: "Implement feature.",
    });

    expect(branchDoc).toContain("origin's default branch");
    expect(branchDoc).toContain("git fetch origin");
    expect(branchDoc).toContain("origin/feat/codex-cloud");
    expect(branchDoc).toContain("commit abc1234");
    expect(branchDoc).toContain("Never push to master, main or any other branch.");

    const readOnlyDoc = buildTaskDocument({
      backend: "codex",
      commit: "abc1234",
      mode: { kind: "read-only" },
      taskBody: "Run tests.",
    });

    expect(readOnlyDoc).toContain("This is a read-only task.");
    expect(readOnlyDoc).toContain("git fetch origin");
    expect(readOnlyDoc).toContain("abc1234");
    expect(readOnlyDoc).toContain("Do not change, commit or push anything.");
  });
});

describe("codex args and JSONL parser", () => {
  it("builds codex exec and resume argv cleanly", () => {
    expect(
      buildCodexExecArgs({
        cwd: "C:\\repos\\app",
        model: "gpt-6.2-sol",
        effort: "medium",
        envId: null,
      }),
    ).toEqual([
      "exec",
      "--cloud",
      "--model",
      "gpt-6.2-sol",
      "--effort",
      "medium",
      "--json",
      "-C",
      "C:\\repos\\app",
      "-",
    ]);

    expect(
      buildCodexExecArgs({
        cwd: "/repos/app",
        model: "gpt-6.3-astra",
        effort: "high",
        envId: "env_prod",
      }),
    ).toEqual([
      "exec",
      "--cloud",
      "--model",
      "gpt-6.3-astra",
      "--effort",
      "high",
      "--env",
      "env_prod",
      "--json",
      "-C",
      "/repos/app",
      "-",
    ]);

    expect(
      buildCodexResumeArgs({
        sessionId: "550e8400-e29b-41d4-a716-446655440000",
      }),
    ).toEqual([
      "exec",
      "resume",
      "--cloud",
      "--json",
      "550e8400-e29b-41d4-a716-446655440000",
      "-",
    ]);

    expect(
      buildCodexResumeArgs({
        sessionId: "thread_99",
        effort: "high",
      }),
    ).toEqual([
      "exec",
      "resume",
      "--cloud",
      "--effort",
      "high",
      "--json",
      "thread_99",
      "-",
    ]);
  });

  it("parses Codex JSONL output, prefers final_answer, skips warnings, and extracts errors", () => {
    const stdout = [
      "Warning: non-json diagnostic line",
      JSON.stringify({
        type: "thread.started",
        thread_id: "550e8400-e29b-41d4-a716-446655440000",
      }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "i1",
          type: "agent_message",
          text: "Checking repository...",
          phase: "commentary",
        },
      }),
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "i2",
          type: "agent_message",
          text: "All 42 tests passed.",
          phase: "final_answer",
        },
      }),
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "i3",
          type: "agent_message",
          text: "Trailing commentary note",
          phase: "commentary",
        },
      }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100 } }),
    ].join("\n");

    expect(parseCodexJsonlOutput(stdout)).toEqual({
      sessionId: "550e8400-e29b-41d4-a716-446655440000",
      finalMessage: "All 42 tests passed.",
      turnCompleted: true,
      error: null,
    });

    const fallbackStdout = [
      JSON.stringify({ type: "thread.started", thread_id: "thread_fallback" }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "i1", type: "agent_message", text: "First note" },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "i2", type: "agent_message", text: "Second note" },
      }),
    ].join("\n");
    expect(parseCodexJsonlOutput(fallbackStdout)).toEqual({
      sessionId: "thread_fallback",
      finalMessage: "Second note",
      turnCompleted: false,
      error: null,
    });

    const failedStdout = [
      JSON.stringify({ type: "thread.started", thread_id: "thread_err" }),
      JSON.stringify({
        type: "turn.failed",
        error: { message: "Rate limit exceeded" },
      }),
    ].join("\n");
    expect(parseCodexJsonlOutput(failedStdout)).toEqual({
      sessionId: "thread_err",
      finalMessage: null,
      turnCompleted: false,
      error: "Rate limit exceeded",
    });
  });
});

describe("classifyCodexError", () => {
  it("classifies rate-limit and usage-limit failures with HTTP 429", () => {
    expect(
      classifyCodexError(
        "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 6:00 PM.",
      ),
    ).toEqual({ category: "rate-limit", httpStatusCode: 429 });
    expect(classifyCodexError("HTTP 429 Too Many Requests")).toEqual({
      category: "rate-limit",
      httpStatusCode: 429,
    });
    expect(classifyCodexError("Rate-limit reached; quota exhausted")).toEqual({
      category: "rate-limit",
      httpStatusCode: 429,
    });
  });

  it("classifies auth, overload, connection, context-window, and unknown errors", () => {
    expect(classifyCodexError("401 Unauthorized: run codex login")).toEqual({
      category: "unauthorized",
      httpStatusCode: 401,
    });
    expect(classifyCodexError("Not logged in. Please sign in.")).toEqual({
      category: "unauthorized",
      httpStatusCode: 401,
    });
    expect(classifyCodexError("Authentication token expired")).toEqual({
      category: "unauthorized",
      httpStatusCode: 401,
    });

    expect(classifyCodexError("503 Service Unavailable")).toEqual({
      category: "overloaded",
      httpStatusCode: 503,
    });
    expect(classifyCodexError("529 server overloaded, temporarily unavailable")).toEqual({
      category: "overloaded",
      httpStatusCode: 503,
    });

    expect(classifyCodexError("connect ECONNREFUSED 127.0.0.1:443")).toEqual({
      category: "connection-failed",
      httpStatusCode: null,
    });
    expect(classifyCodexError("fetch failed: socket hang up")).toEqual({
      category: "connection-failed",
      httpStatusCode: null,
    });
    expect(classifyCodexError("network error: ETIMEDOUT")).toEqual({
      category: "connection-failed",
      httpStatusCode: null,
    });

    expect(classifyCodexError("Maximum context length exceeded")).toEqual({
      category: "context-window-exceeded",
      httpStatusCode: null,
    });
    expect(classifyCodexError("Context window full: too many tokens")).toEqual({
      category: "context-window-exceeded",
      httpStatusCode: null,
    });

    expect(classifyCodexError("Unexpected internal failure")).toEqual({
      category: "unknown",
      httpStatusCode: null,
    });
  });
});

describe("buildCodexCloudModels", () => {
  it("exposes the expanded built-in catalog by default", () => {
    expect(CODEX_CLOUD_MODELS.map((m) => m.id)).toEqual([
      "gpt-6.2-sol",
      "gpt-6.3-astra",
      "gpt-6.2-astra",
      "gpt-6.1-terra",
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-6-luna",
    ]);
    expect(CODEX_CLOUD_FALLBACK_MODELS.map((m) => m.id)).toEqual(
      CODEX_CLOUD_MODELS.map((m) => m.id),
    );
    expect(CODEX_CLOUD_MODELS.filter((m) => m.isDefault).map((m) => m.id)).toEqual([
      "gpt-6.2-sol",
    ]);
  });

  it("supports custom default model, default effort, and extra model slugs while ignoring invalid entries", () => {
    const models = buildCodexCloudModels({
      defaultModel: "gpt-6.3-astra",
      defaultEffort: "xhigh",
      extraModels: ["gpt-6.4-custom", "gpt-6.3-astra", "bad model!", "   "],
    });

    expect(models.filter((m) => m.isDefault)).toHaveLength(1);
    const defaultEntry = models.find((m) => m.isDefault);
    expect(defaultEntry).toMatchObject({
      id: "gpt-6.3-astra",
      defaultReasoningEffort: "xhigh",
    });
    expect(models.find((m) => m.id === "gpt-6.4-custom")).toMatchObject({
      id: "gpt-6.4-custom",
      model: "gpt-6.4-custom",
      displayName: "gpt-6.4-custom",
      description: "Custom Codex Cloud model.",
      isDefault: false,
      defaultReasoningEffort: "medium",
    });
    expect(models.some((m) => m.id === "bad model!")).toBe(false);

    const customDefaultFallback = buildCodexCloudFallbackModels({
      defaultModel: "gpt-7-preview",
      defaultEffort: "max",
    });
    expect(customDefaultFallback.filter((m) => m.isDefault)).toEqual([
      expect.objectContaining({
        id: "gpt-7-preview",
        isDefault: true,
        defaultReasoningEffort: "max",
      }),
    ]);

    const invalidDefault = buildCodexCloudModels({
      defaultModel: "invalid model",
    });
    expect(invalidDefault.filter((m) => m.isDefault).map((m) => m.id)).toEqual([
      "gpt-6.2-sol",
    ]);
  });
});

describe("buildCloudCommand", () => {
  it("places --model and --effort before --cloud on win32", () => {
    const cmd = buildCloudCommand({
      cwd: "C:\\repos\\app",
      taskFile: "C:\\temp\\task.md",
      name: "lint-fix",
      model: "sonnet",
      effort: "medium",
      platform: "win32",
    });

    expect(cmd).toBe(
      "Set-Location -LiteralPath 'C:\\repos\\app'; claude --model 'sonnet' --effort 'medium' --cloud (Get-Content -Raw -LiteralPath 'C:\\temp\\task.md') --name 'lint-fix'",
    );
  });

  it("rejects single quotes in Windows paths", () => {
    expect(() =>
      buildCloudCommand({
        cwd: "C:\\user's\\repo",
        taskFile: "C:\\temp\\task.md",
        name: "lint-fix",
        model: "sonnet",
        effort: "medium",
        platform: "win32",
      }),
    ).toThrow(/single quote/i);
  });

  it("single-quote-escapes paths and places --model and --effort before --cloud on POSIX", () => {
    const cmd = buildCloudCommand({
      cwd: "/home/dev/o'reilly/app",
      taskFile: "/tmp/it's-task.md",
      name: "heavy-refactor",
      model: "opus",
      effort: "high",
      platform: "linux",
    });

    expect(cmd).toBe(
      `cd '/home/dev/o'\\''reilly/app' && claude --model 'opus' --effort 'high' --cloud "$(cat '/tmp/it'\\''s-task.md')" --name 'heavy-refactor'`,
    );
  });

  it("rejects empty paths and newline or null control characters in launch paths", () => {
    for (const badPath of ["", "/tmp/a\nb", "/tmp/a\rb", "/tmp/a\0b"]) {
      expect(() =>
        buildCloudCommand({
          cwd: badPath,
          taskFile: "/tmp/task.md",
          name: "lint-fix",
          model: "sonnet",
          effort: "medium",
          platform: "linux",
        }),
      ).toThrow(/newline or null/i);

      expect(() =>
        buildCloudCommand({
          cwd: "C:\\repos\\app",
          taskFile: badPath,
          name: "lint-fix",
          model: "sonnet",
          effort: "medium",
          platform: "win32",
        }),
      ).toThrow(/newline or null/i);

      expect(() =>
        buildCodexExecArgs({
          cwd: badPath,
          model: "gpt-6.2-sol",
          effort: "medium",
        }),
      ).toThrow(/newline or null/i);

      expect(() =>
        buildRelayPrompt({
          repoDir: badPath,
          taskFile: "/tmp/task.md",
          name: "lint-fix",
          mode: { kind: "read-only" },
          tier: "standard",
          model: "sonnet",
          effort: "medium",
          pollIntervalSeconds: 90,
          timeoutMinutes: 60,
        }),
      ).toThrow(/newline or null/i);
    }
  });
});

describe("parseCloudSessionOutput and isInteractivePrompt", () => {
  it("strips ANSI escapes, extracts session id/url, and filters boilerplate notes", () => {
    const raw = [
      "claude --model 'sonnet' --effort 'medium' --cloud ...",
      "\x1b[32mCreated cloud session: lint-fix\x1b[0m",
      "\x1b[36mView: https://claude.ai/code/session_01XyZ99?from=cli\x1b[0m",
      "Resume with: claude --teleport session_01XyZ99",
      "This checkout is on a detached HEAD.",
      "PS C:\\repo>",
    ].join("\r\n");

    expect(parseCloudSessionOutput(raw)).toEqual({
      sessionId: "session_01XyZ99",
      url: "https://claude.ai/code/session_01XyZ99",
      notes: ["This checkout is on a detached HEAD."],
    });
  });

  it("returns undefined when no cloud session was created", () => {
    expect(parseCloudSessionOutput("Error: not authenticated")).toBeUndefined();
    expect(parseCloudSessionOutput("Created cloud session: pending")).toBeUndefined();
  });

  it("detects trust and confirmation prompts even with ANSI codes", () => {
    expect(isInteractivePrompt("\x1b[1mDo you trust this folder?\x1b[0m")).toBe(true);
    expect(isInteractivePrompt("Trustthisfolder?")).toBe(true);
    expect(isInteractivePrompt("Continue (y/n)?")).toBe(true);
    expect(isInteractivePrompt("❯ 1. Yes, I trust this folder")).toBe(true);
    expect(isInteractivePrompt("Created cloud session: x\nView: https://claude.ai/code/session_1")).toBe(false);
  });
});

describe("buildPollSchedule", () => {
  it("computes stepped polling schedule and clamps bounds", () => {
    expect(buildPollSchedule(90)).toEqual([60, 90, 120]);
    expect(buildPollSchedule(15)).toEqual([15, 15, 20]);
    expect(buildPollSchedule(600)).toEqual([400, 600, 600]);
  });
});

describe("evaluateConcurrencyLimit", () => {
  it("blocks when global limit is reached", () => {
    const verdict = evaluateConcurrencyLimit({
      running: [
        { id: "thr_1", hostId: "host_a" },
        { id: "thr_2", hostId: "host_b" },
      ],
      targetHostId: "host_a",
      config: {
        globalLimit: 2,
        hosts: [{ id: "host_a", name: "PC", effectiveLimit: 8 }],
      },
    });

    expect(verdict.blocked).toBe(true);
    if (verdict.blocked) {
      expect(verdict.message).toContain("2 of 2");
      expect(verdict.hint).toContain("bb concurrency-limit global 3");
    }
  });

  it("blocks when host limit is reached", () => {
    const verdict = evaluateConcurrencyLimit({
      running: [
        { id: "thr_1", hostId: "host_a" },
        { id: "thr_2", hostId: "host_a" },
        { id: "thr_3", hostId: "host_b" },
      ],
      targetHostId: "host_a",
      config: {
        globalLimit: null,
        hosts: [{ id: "host_a", name: "MainPC", effectiveLimit: 2 }],
      },
    });

    expect(verdict.blocked).toBe(true);
    if (verdict.blocked) {
      expect(verdict.message).toContain("MainPC");
      expect(verdict.message).toContain("2 of 2");
      expect(verdict.hint).toContain("bb concurrency-limit host host_a 3");
    }
  });

  it("allows spawning when under both global and host limits or host is unknown", () => {
    expect(
      evaluateConcurrencyLimit({
        running: [{ id: "thr_1", hostId: "host_a" }],
        targetHostId: "host_a",
        config: {
          globalLimit: 4,
          hosts: [{ id: "host_a", name: "MainPC", effectiveLimit: 2 }],
        },
      }),
    ).toEqual({ blocked: false });

    expect(
      evaluateConcurrencyLimit({
        running: [{ id: "thr_1", hostId: "host_other" }],
        targetHostId: "host_missing",
        config: {
          globalLimit: null,
          hosts: [{ id: "host_a", name: "MainPC", effectiveLimit: 1 }],
        },
      }),
    ).toEqual({ blocked: false });
  });
});

describe("buildRelayPrompt", () => {
  it("includes exact start command, stepped polling schedule, timeout, and safety rules", () => {
    const prompt = buildRelayPrompt({
      repoDir: "C:\\repos\\my app",
      taskFile: "C:\\temp\\task.md",
      name: "api-tests",
      mode: { kind: "branch", branch: "feat/api-tests" },
      tier: "heavy",
      model: "opus",
      effort: "high",
      pollIntervalSeconds: 90,
      timeoutMinutes: 45,
    });

    expect(prompt).toContain("bb cloud-worker start --backend claude");
    expect(prompt).toContain("--branch feat/api-tests");
    expect(prompt).toContain("--tier heavy --model opus --effort high");
    expect(prompt).toContain("mcp__claude-code-remote__list_events");
    expect(prompt).toContain(
      "wait 60 seconds before the first poll, 90 seconds before the second poll, and 120 seconds between subsequent polls until the newest row is `[turn ended ...]`",
    );
    expect(prompt).toContain("after 45 minutes");
    expect(prompt).toContain("Never answer folder trust or confirmation prompts");
    expect(prompt).toContain("Never stop bun, node, or docker processes by name");
    expect(prompt).toContain("word-for-word");
  });
});

describe("runs KV store", () => {
  it("stores concurrent runs under independent keys without overwriting each other", async () => {
    const kv = createMemoryKv();
    const runs = [
      makeRun({ sessionId: "session_A", startedAt: "2026-12-30T10:00:00.000Z" }),
      makeRun({ sessionId: "session_B", startedAt: "2026-12-30T12:00:00.000Z" }),
      makeRun({ sessionId: "session_C", startedAt: "2026-12-30T11:00:00.000Z" }),
    ];

    await Promise.all(runs.map((run) => saveRun(kv, run)));

    expect(kv.data.has(runKey("session_A"))).toBe(true);
    expect(kv.data.has(runKey("session_B"))).toBe(true);
    expect(kv.data.has(runKey("session_C"))).toBe(true);
    expect(await getRun(kv, "session_B")).toEqual(runs[1]);

    const listed = await listRuns(kv);
    expect(listed.map((r) => r.sessionId)).toEqual([
      "session_B",
      "session_C",
      "session_A",
    ]);
  });

  it("skips malformed rows and enforces limit cap of 100", async () => {
    const kv = createMemoryKv();
    await kv.set("run:broken", { sessionId: 123 });
    await kv.set("other:key", { unrelated: true });
    for (let i = 0; i < 105; i += 1) {
      await saveRun(
        kv,
        makeRun({
          sessionId: `session_${String(i).padStart(3, "0")}`,
          startedAt: new Date(Date.UTC(2026, 11, 30, 0, i, 0)).toISOString(),
        }),
      );
    }

    const capped = await listRuns(kv, { limit: 500 });
    expect(capped).toHaveLength(100);
    expect(capped[0]?.sessionId).toBe("session_104");
    expect(await getRun(kv, "broken")).toBeUndefined();
  });

  it("reads legacy Claude runs without backend/envId and filters by backend before limit", async () => {
    const kv = createMemoryKv();
    await kv.set("run:session_legacy", {
      sessionId: "session_legacy",
      url: "https://claude.ai/code/session_legacy",
      name: "legacy",
      repoPath: "/repo",
      commit: "111111",
      branch: null,
      tier: "standard",
      model: "sonnet",
      effort: "medium",
      parentThreadId: null,
      relayThreadId: null,
      startedAt: "2026-12-30T10:00:00.000Z",
    });

    await saveRun(
      kv,
      makeRun({
        sessionId: "codex-older",
        backend: "codex",
        url: null,
        envId: "env_1",
        model: "gpt-6.2-sol",
        startedAt: "2026-12-30T09:00:00.000Z",
      }),
    );

    await saveRun(
      kv,
      makeRun({
        sessionId: "session_newer",
        backend: "claude",
        startedAt: "2026-12-30T11:00:00.000Z",
      }),
    );

    expect(await getRun(kv, "session_legacy")).toMatchObject({
      sessionId: "session_legacy",
      backend: "claude",
      envId: null,
    });

    const codexOnly = await listRuns(kv, { backend: "codex", limit: 1 });
    expect(codexOnly).toHaveLength(1);
    expect(codexOnly[0]).toMatchObject({
      sessionId: "codex-older",
      backend: "codex",
      url: null,
      envId: "env_1",
    });

    const claudeOnly = await listRuns(kv, { backend: "claude", limit: 10 });
    expect(claudeOnly.map((r) => r.sessionId)).toEqual([
      "session_newer",
      "session_legacy",
    ]);
  });
});

describe("createGitInspector", () => {
  it("reads repo root, HEAD commit, remote containment, and dirty state", async () => {
    const inspect = createGitInspector(async (args) => {
      const cmd = args.join(" ");
      if (cmd === "rev-parse --show-toplevel") {
        return { stdout: "/work/repo\n", stderr: "", exitCode: 0 };
      }
      if (cmd === "rev-parse HEAD") {
        return { stdout: "1111222233334444\n", stderr: "", exitCode: 0 };
      }
      if (cmd === "branch -r --contains 1111222233334444") {
        return { stdout: "  origin/main\n", stderr: "", exitCode: 0 };
      }
      if (cmd === "status --porcelain") {
        return { stdout: " M README.md\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: `unexpected ${cmd}`, exitCode: 1 };
    });

    await expect(inspect("/work/repo/sub")).resolves.toEqual({
      repoRoot: "/work/repo",
      commit: "1111222233334444",
      pushedToRemote: true,
      dirty: true,
    });
  });

  it("reports pushedToRemote false when commit is not on any remote branch", async () => {
    const inspect = createGitInspector(async (args) => {
      const cmd = args.join(" ");
      if (cmd === "rev-parse --show-toplevel") return { stdout: "/repo\n", stderr: "", exitCode: 0 };
      if (cmd === "rev-parse HEAD") return { stdout: "deadbeef\n", stderr: "", exitCode: 0 };
      if (cmd === "branch -r --contains deadbeef") return { stdout: "\n", stderr: "", exitCode: 0 };
      if (cmd === "status --porcelain") return { stdout: "", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "fail", exitCode: 1 };
    });

    const state = await inspect("/repo");
    expect(state.pushedToRemote).toBe(false);
    expect(state.dirty).toBe(false);
  });
});

describe("codex subprocess runner", () => {
  it("resolves codex.cmd on Windows to node + sibling @openai/codex/bin/codex.js", () => {
    const existing = new Set([
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd",
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js",
    ]);

    const resolved = resolveCodexCommand({
      platform: "win32",
      env: { Path: "C:\\Windows\\System32;\"C:\\Users\\dev\\AppData\\Roaming\\npm\"" },
      existsSync: (p) => existing.has(p),
      execPath: "C:\\Program Files\\nodejs\\node.exe",
    });

    expect(resolved).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      prefixArgs: [
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js",
      ],
    });

    const electronExisting = new Set([
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd",
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js",
    ]);
    expect(
      resolveCodexCommand({
        platform: "win32",
        env: {
          Path: "C:\\Program Files\\nodejs;C:\\Users\\dev\\AppData\\Roaming\\npm",
        },
        existsSync: (p) => electronExisting.has(p),
        execPath: "C:\\Users\\dev\\AppData\\Local\\Programs\\bb\\bb.exe",
      }),
    ).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      prefixArgs: [
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js",
      ],
    });
  });

  it("prefers codex.exe over codex.cmd on Windows and falls back cleanly on POSIX", () => {
    const existing = new Set([
      "C:\\tools\\codex.exe",
      "C:\\npm\\codex.cmd",
      "C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js",
    ]);

    expect(
      resolveCodexCommand({
        platform: "win32",
        env: { PATH: "C:\\npm;C:\\tools" },
        existsSync: (p) => existing.has(p),
      }),
    ).toEqual({
      command: "C:\\tools\\codex.exe",
      prefixArgs: [],
    });

    expect(
      resolveCodexCommand({
        platform: "linux",
        env: { PATH: "/usr/local/bin" },
        existsSync: () => true,
      }),
    ).toEqual({
      command: "codex",
      prefixArgs: [],
    });

    expect(
      resolveCodexCommand({
        platform: "win32",
        env: { PATH: "C:\\empty" },
        existsSync: () => false,
      }),
    ).toEqual({
      command: "codex",
      prefixArgs: [],
    });
  });

  it("pipes stdin with EOF, captures stdout/stderr, and enforces abort and timeout", async () => {
    const nodeRunner = createCodexRunner(() => ({
      command: process.execPath,
      prefixArgs: [],
    }));

    const res = await nodeRunner({
      args: [
        "-e",
        "let s=''; process.stdin.on('data', d => s += d); process.stdin.on('end', () => { process.stdout.write('ECHO:' + s); process.stderr.write('WARN'); });",
      ],
      stdinText: "hello-codex",
      cwd: process.cwd(),
      timeoutMs: 10_000,
    });

    expect(res).toEqual({
      stdout: "ECHO:hello-codex",
      stderr: "WARN",
      exitCode: 0,
    });

    const controller = new AbortController();
    const abortedPromise = nodeRunner({
      args: ["-e", "setTimeout(() => {}, 10000)"],
      stdinText: "",
      cwd: process.cwd(),
      signal: controller.signal,
      timeoutMs: 10_000,
    });
    setTimeout(() => controller.abort(), 50);
    await expect(abortedPromise).rejects.toMatchObject({ name: "AbortError" });

    await expect(
      nodeRunner({
        args: ["-e", "setTimeout(() => {}, 10000)"],
        stdinText: "",
        cwd: process.cwd(),
        timeoutMs: 80,
      }),
    ).rejects.toMatchObject({ name: "TimeoutError" });
  });
});
