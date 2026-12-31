import {
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V2,
  THREAD_DELTA_GRAMMAR_V3,
  providerHealthResultSchema,
  type AvailableModel,
  type ProviderHealthResult,
} from "@get-bb/plugin-sdk/provider-bridge";
import {
  experimental_assembleCapturedThreadEvents,
  experimental_captureBridgeJsonRpcOutput,
  experimental_createBridgeJsonRpcTestHarness,
  experimental_formatConformanceReport,
  experimental_runBridgeConformance,
} from "@get-bb/plugin-sdk/provider-bridge/testing";
import { describe, expect, it } from "vitest";
import { experimental_providerBridge } from "../host.ts";
import { createCodexCloudBridge } from "../src/codex-bridge.ts";
import {
  createCodexStreamSpawner,
  type CodexStreamExit,
  type CodexStreamInput,
  type CodexStreamSpawner,
} from "../src/codex.ts";
import { CODEX_CLOUD_MODELS } from "../src/codex-models.ts";

function makeBaseOptions(overrides: Record<string, unknown> = {}) {
  return {
    approvalReviewer: null,
    permissionEscalation: null,
    permissionMode: "full",
    permissionScope: "full",
    ...overrides,
  };
}

function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error("Timed out waiting for bridge condition"));
        return;
      }
      setTimeout(check, 5);
    };
    check();
  });
}

describe("createCodexStreamSpawner", () => {
  it("streams chunked lines with CRLF, flushes trailing partial line, delivers stdin EOF, and kills only its child", async () => {
    const spawner = createCodexStreamSpawner(() => ({
      command: process.execPath,
      prefixArgs: [],
    }));

    const received: string[] = [];
    const handle = spawner({
      args: [
        "-e",
        [
          "let stdin='';",
          "process.stdin.on('data', d => stdin += d);",
          "process.stdin.on('end', () => {",
          "  process.stdout.write('part');",
          "  setTimeout(() => {",
          "    process.stdout.write('1\\r\\nline2:' + stdin + '\\ntrailing');",
          "    process.stderr.write('err-tail');",
          "  }, 10);",
          "});",
        ].join(" "),
      ],
      stdinText: "payload",
      cwd: process.cwd(),
      onStdoutLine: (line) => received.push(line),
    });

    const exit = await handle.done;
    expect(exit.exitCode).toBe(0);
    expect(exit.stderr).toBe("err-tail");
    expect(received).toEqual(["part1", "line2:payload", "trailing"]);

    const sleeper = spawner({
      args: ["-e", "setTimeout(() => {}, 10000)"],
      stdinText: "",
      cwd: process.cwd(),
      onStdoutLine: () => {},
    });
    sleeper.kill();
    const killedExit = await sleeper.done;
    expect(killedExit.exitCode === null || killedExit.exitCode !== 0).toBe(
      true,
    );
  });
});

describe("codex-cloud provider bridge", () => {
  it("exports experimental_providerBridge from host.ts without side effects", () => {
    expect(experimental_providerBridge.experimental_apiVersion).toBe(1);
    expect(typeof experimental_providerBridge.handleLine).toBe("function");
    expect(typeof experimental_providerBridge.onClose).toBe("function");
  });

  it("passes the BB provider bridge conformance suite in-process", async () => {
    let sessionSeq = 0;
    const spawnCodex: CodexStreamSpawner = (input) => {
      let resolveExit!: (exit: CodexStreamExit) => void;
      const done = new Promise<CodexStreamExit>((resolve) => {
        resolveExit = resolve;
      });
      let finished = false;
      const finish = (exit: CodexStreamExit) => {
        if (finished) return;
        finished = true;
        resolveExit(exit);
      };

      const isInterruptible = input.stdinText.includes("__INTERRUPTIBLE__");
      const isZeroWork = input.stdinText.includes("__ZERO_WORK__");
      const isResume = input.args[1] === "resume";
      const codexId = isResume
        ? input.args[input.args.length - 2]!
        : `codex_uuid_${++sessionSeq}`;

      const timer = setTimeout(() => {
        if (finished) return;
        input.onStdoutLine(
          JSON.stringify({ type: "thread.started", thread_id: codexId }),
        );
        if (isInterruptible) {
          return;
        }
        if (!isZeroWork) {
          input.onStdoutLine(
            JSON.stringify({
              type: "item.completed",
              item: {
                id: "item_1",
                type: "agent_message",
                text: `Reply for ${input.stdinText}`,
              },
            }),
          );
        }
        input.onStdoutLine(JSON.stringify({ type: "turn.completed" }));
        finish({ exitCode: 0, signal: null, stderr: "" });
      }, 5);

      return {
        done,
        kill: () => {
          clearTimeout(timer);
          finish({ exitCode: null, signal: "SIGTERM", stderr: "" });
        },
      };
    };

    const bridge = createCodexCloudBridge({ spawnCodex });
    const captured = experimental_captureBridgeJsonRpcOutput();
    try {
      const report = await experimental_runBridgeConformance({
        providerId: "codex-cloud",
        transport: {
          send: (line) => bridge.handleLine(line),
          takeMessages: () => captured.takeMessages(),
          close: () => bridge.onClose?.(),
        },
        session: {
          cwd: process.cwd(),
          promptInput: [{ type: "text", text: "Hello Codex Cloud", mentions: [] }],
          interruptiblePromptInput: [
            { type: "text", text: "__INTERRUPTIBLE__", mentions: [] },
          ],
          zeroWorkPromptInput: [
            { type: "text", text: "__ZERO_WORK__", mentions: [] },
          ],
        },
        timeoutMs: 5_000,
      });

      if (!report.passed) {
        console.error(experimental_formatConformanceReport(report));
      }
      expect(report.passed).toBe(true);
    } finally {
      captured.restore();
    }
  });

  it("answers provider/health for ready, unauthenticated, and not_installed states", async () => {
    const scenarios: ProviderHealthResult[] = [
      {
        supported: true,
        health: {
          status: "ready",
          installedVersion: "0.42.0",
          minimumSupportedVersion: null,
          canInstall: false,
          canUpdate: false,
          accountEmail: null,
          planLabel: "ChatGPT",
          loginCommand: "codex login",
          statusMessage: "Logged in using ChatGPT",
        },
      },
      {
        supported: true,
        health: {
          status: "unauthenticated",
          installedVersion: "0.42.0",
          minimumSupportedVersion: null,
          canInstall: false,
          canUpdate: false,
          accountEmail: null,
          planLabel: null,
          loginCommand: "codex login",
          statusMessage: "Not logged in",
        },
      },
      {
        supported: true,
        health: {
          status: "not_installed",
          installedVersion: null,
          minimumSupportedVersion: null,
          canInstall: false,
          canUpdate: false,
          accountEmail: null,
          planLabel: null,
          loginCommand: "codex login",
          statusMessage: "Codex CLI was not found",
        },
      },
    ];

    for (const expected of scenarios) {
      let seenEnv: NodeJS.ProcessEnv | undefined;
      const bridge = createCodexCloudBridge({
        probeHealth: async (env) => {
          seenEnv = env;
          return expected;
        },
      });
      const harness = experimental_createBridgeJsonRpcTestHarness((line) =>
        bridge.handleLine(line),
      );
      try {
        harness.sendRequest(1, "provider/health", {
          providerId: "codex-cloud",
          envVars: { CUSTOM_FLAG: "yes" },
        });
        const response = await harness.waitForResponse(1);
        expect(response.error).toBeUndefined();
        expect(providerHealthResultSchema.parse(response.result)).toEqual(
          expected,
        );
        expect(seenEnv?.CUSTOM_FLAG).toBe("yes");
      } finally {
        harness.restore();
      }
    }
  });

  it("answers model/list with the curated Codex Cloud catalog", async () => {
    const bridge = createCodexCloudBridge();
    const harness = experimental_createBridgeJsonRpcTestHarness((line) =>
      bridge.handleLine(line),
    );
    try {
      harness.sendRequest(1, "model/list", {});
      const response = await harness.waitForResponse(1);
      expect(response.error).toBeUndefined();
      const result = response.result as {
        models: AvailableModel[];
        selectedOnlyModels: AvailableModel[];
      };
      expect(result.models).toEqual(CODEX_CLOUD_MODELS);
      expect(result.selectedOnlyModels).toEqual([]);
      expect(result.models.filter((m) => m.isDefault).map((m) => m.id)).toEqual([
        "gpt-6.2-sol",
      ]);
      for (const model of result.models) {
        expect(model.model).toBe(model.id);
        expect(model.reasoningDiscovery).toBe("known");
        expect(model.supportedReasoningEfforts.map((e) => e.reasoningEffort)).toEqual([
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
        ]);
      }

      harness.sendRequest(2, "model/list", {
        selectedModel: "gpt-6.5-selected",
        providerOptions: {
          defaultModel: "gpt-6.3-astra",
          defaultEffort: "xhigh",
          extraModels: ["gpt-6.4-custom"],
        },
      });
      const dynamicRes = await harness.waitForResponse(2);
      expect(dynamicRes.error).toBeUndefined();
      const dynamicResult = dynamicRes.result as {
        models: AvailableModel[];
        selectedOnlyModels: AvailableModel[];
      };
      expect(
        dynamicResult.models.filter((m) => m.isDefault).map((m) => ({
          id: m.id,
          defaultReasoningEffort: m.defaultReasoningEffort,
        })),
      ).toEqual([{ id: "gpt-6.3-astra", defaultReasoningEffort: "xhigh" }]);
      expect(dynamicResult.models.some((m) => m.id === "gpt-6.4-custom")).toBe(
        true,
      );
      expect(dynamicResult.selectedOnlyModels).toEqual([
        expect.objectContaining({
          id: "gpt-6.5-selected",
          model: "gpt-6.5-selected",
          isDefault: false,
        }),
      ]);

      harness.sendRequest(3, "model/list", {
        selectedModel: "gpt-6.3-astra",
      });
      const existingSelected = await harness.waitForResponse(3);
      expect(
        (existingSelected.result as { selectedOnlyModels: AvailableModel[] })
          .selectedOnlyModels,
      ).toEqual([]);
    } finally {
      harness.restore();
    }
  });

  it("runs exec on turn 1, updates thread/identity to Codex UUID, and resumes both live and after release", async () => {
    const spawnCalls: CodexStreamInput[] = [];
    const spawnCodex: CodexStreamSpawner = (input) => {
      spawnCalls.push(input);
      const isResume = input.args[1] === "resume";
      const done = new Promise<CodexStreamExit>((resolve) => {
        setTimeout(() => {
          if (!isResume) {
            input.onStdoutLine(
              JSON.stringify({
                type: "thread.started",
                thread_id: "550e8400-e29b-41d4-a716-446655440000",
              }),
            );
          }
          input.onStdoutLine(
            JSON.stringify({
              type: "item.completed",
              item: {
                id: "m1",
                type: "agent_message",
                text: isResume ? "Follow-up answer" : "Initial answer",
              },
            }),
          );
          input.onStdoutLine(JSON.stringify({ type: "turn.completed" }));
          resolve({ exitCode: 0, signal: null, stderr: "" });
        }, 5);
      });
      return { done, kill: () => {} };
    };

    let seq = 0;
    const bridge = createCodexCloudBridge({
      spawnCodex,
      randomId: () => `id_${++seq}`,
    });
    const harness = experimental_createBridgeJsonRpcTestHarness((line) =>
      bridge.handleLine(line),
    );
    try {
      harness.sendRequest(1, "initialize", {
        protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
        client: { name: "test", version: "1.0.0" },
        grammarVersions: [THREAD_DELTA_GRAMMAR_V2, THREAD_DELTA_GRAMMAR_V3],
      });
      await harness.waitForResponse(1);

      harness.sendRequest(2, "thread/start", {
        threadId: "thr_1",
        cwd: "/repo/app",
        options: makeBaseOptions(),
        instructionMode: "append",
      });
      const startRes = await harness.waitForResponse(2);
      const provisionalId = (
        startRes.result as { providerThreadId: string }
      ).providerThreadId;
      expect(provisionalId).toBe("pending:id_1");

      harness.sendRequest(3, "turn/start", {
        threadId: "thr_1",
        providerThreadId: provisionalId,
        clientRequestId: "creq_23456789ab",
        input: [
          { type: "text", text: "Run tests." },
          { type: "localFile", path: "/repo/app/spec.md", name: "spec.md" },
        ],
        options: makeBaseOptions({
          instructions: "LOCAL WINDOWS INSTRUCTIONS THAT MUST NOT BE SENT",
          model: "gpt-6.3-astra",
          reasoningLevel: "high",
          providerOptions: {
            codexEnvId: "env_prod",
            extraRules: "- Never push to main.",
          },
        }),
      });
      const turn1Res = await harness.waitForResponse(3);
      expect(turn1Res.error).toBeUndefined();
      await waitForCondition(() =>
        harness.messages.some(
          (m) =>
            m.method === "thread/delta" &&
            Array.isArray((m.params as { deltas?: unknown[] })?.deltas) &&
            (m.params as { deltas: { kind: string }[] }).deltas.some(
              (d) => d.kind === "turn.boundary",
            ),
        ),
      );

      expect(spawnCalls[0]?.args).toEqual([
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
        "/repo/app",
        "-",
      ]);
      expect(spawnCalls[0]?.stdinText).toContain("Rules from the coordinator.");
      expect(spawnCalls[0]?.stdinText).toContain("- Never push to main.");
      expect(spawnCalls[0]?.stdinText).toContain("Run tests.");
      expect(spawnCalls[0]?.stdinText).toContain(
        "[Local file: spec.md (/repo/app/spec.md)]",
      );
      expect(spawnCalls[0]?.stdinText).not.toContain(
        "LOCAL WINDOWS INSTRUCTIONS",
      );

      const identityUpdates = harness.messages.filter(
        (m) => m.method === "thread/identity",
      );
      expect(identityUpdates.map((m) => m.params)).toContainEqual({
        threadId: "thr_1",
        providerThreadId: "550e8400-e29b-41d4-a716-446655440000",
        sessionRestorable: true,
      });

      const boundaryCountAfterTurn1 = harness.messages.filter(
        (m) =>
          m.method === "thread/delta" &&
          (m.params as { deltas: { kind: string }[] }).deltas.some(
            (d) => d.kind === "turn.boundary",
          ),
      ).length;

      harness.sendRequest(4, "turn/start", {
        threadId: "thr_1",
        providerThreadId: "550e8400-e29b-41d4-a716-446655440000",
        clientRequestId: "creq_23456789ac",
        input: [{ type: "text", text: "Fix the lint issue." }],
        options: makeBaseOptions({
          model: "gpt-6.2-sol",
          reasoningLevel: "medium",
          providerOptions: {
            extraRules: "- Never push to main.",
          },
        }),
      });
      const turn2Res = await harness.waitForResponse(4);
      expect(turn2Res.error).toBeUndefined();
      await waitForCondition(
        () =>
          harness.messages.filter(
            (m) =>
              m.method === "thread/delta" &&
              (m.params as { deltas: { kind: string }[] }).deltas.some(
                (d) => d.kind === "turn.boundary",
              ),
          ).length > boundaryCountAfterTurn1,
      );

      expect(spawnCalls[1]?.args).toEqual([
        "exec",
        "resume",
        "--cloud",
        "--model",
        "gpt-6.2-sol",
        "--effort",
        "medium",
        "--json",
        "550e8400-e29b-41d4-a716-446655440000",
        "-",
      ]);
      expect(spawnCalls[1]?.stdinText).toBe("Fix the lint issue.");

      harness.sendRequest(5, "thread/stop", {
        threadId: "thr_1",
        providerThreadId: "550e8400-e29b-41d4-a716-446655440000",
        intent: "release",
        activeTurnId: null,
      });
      await harness.waitForResponse(5);

      harness.sendRequest(6, "thread/resume", {
        threadId: "thr_1",
        cwd: "/repo/app",
        providerThreadId: provisionalId,
        options: makeBaseOptions(),
        instructionMode: "append",
      });
      const resumeRes = await harness.waitForResponse(6);
      expect(resumeRes.result).toEqual({
        providerThreadId: "550e8400-e29b-41d4-a716-446655440000",
        sessionRestorable: true,
      });

      const boundaryCountAfterTurn2 = harness.messages.filter(
        (m) =>
          m.method === "thread/delta" &&
          (m.params as { deltas: { kind: string }[] }).deltas.some(
            (d) => d.kind === "turn.boundary",
          ),
      ).length;

      harness.sendRequest(7, "turn/start", {
        threadId: "thr_1",
        providerThreadId: "550e8400-e29b-41d4-a716-446655440000",
        clientRequestId: "creq_23456789ad",
        input: [{ type: "text", text: "Third turn after release." }],
        options: makeBaseOptions(),
      });
      const turn3Res = await harness.waitForResponse(7);
      expect(turn3Res.error).toBeUndefined();
      await waitForCondition(
        () =>
          harness.messages.filter(
            (m) =>
              m.method === "thread/delta" &&
              (m.params as { deltas: { kind: string }[] }).deltas.some(
                (d) => d.kind === "turn.boundary",
              ),
          ).length > boundaryCountAfterTurn2,
      );

      expect(spawnCalls[2]?.args).toEqual([
        "exec",
        "resume",
        "--cloud",
        "--model",
        "gpt-6.2-sol",
        "--effort",
        "medium",
        "--json",
        "550e8400-e29b-41d4-a716-446655440000",
        "-",
      ]);

      const assembled = experimental_assembleCapturedThreadEvents(
        harness.messages.flatMap((m) =>
          typeof m.method === "string"
            ? [{ jsonrpc: m.jsonrpc, method: m.method, params: m.params }]
            : [],
        ),
        "codex-cloud",
      );
      const completedMessages = assembled
        .filter(
          (
            event,
          ): event is Extract<typeof event, { type: "item/completed" }> =>
            event.type === "item/completed" &&
            event.item.type === "agentMessage",
        )
        .map((event) =>
          event.item.type === "agentMessage" ? event.item.text : "",
        );
      expect(completedMessages).toEqual([
        "Initial answer",
        "Follow-up answer",
        "Follow-up answer",
      ]);
    } finally {
      harness.restore();
    }
  });

  it("classifies turn failures into provider.error category and errorInfo", async () => {
    const scenarios = [
      {
        threadId: "thr_rate_limit",
        message:
          "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 6:00 PM.",
        expectedCategory: "rate-limit",
        expectedStatus: 429,
      },
      {
        threadId: "thr_unauth",
        message: "401 Unauthorized: run codex login",
        expectedCategory: "unauthorized",
        expectedStatus: 401,
      },
      {
        threadId: "thr_unknown",
        message: "Unexpected internal crash",
        expectedCategory: "unknown",
        expectedStatus: null,
      },
    ];

    for (const scenario of scenarios) {
      const spawnCodex: CodexStreamSpawner = (input) => {
        const done = new Promise<CodexStreamExit>((resolve) => {
          setTimeout(() => {
            input.onStdoutLine(
              JSON.stringify({
                type: "turn.failed",
                error: { message: scenario.message },
              }),
            );
            resolve({ exitCode: 1, signal: null, stderr: "fatal error" });
          }, 5);
        });
        return { done, kill: () => {} };
      };

      const bridge = createCodexCloudBridge({ spawnCodex });
      const harness = experimental_createBridgeJsonRpcTestHarness((line) =>
        bridge.handleLine(line),
      );
      try {
        harness.sendRequest(1, "thread/start", {
          threadId: scenario.threadId,
          cwd: "/repo",
          options: makeBaseOptions(),
          instructionMode: "append",
        });
        const startRes = await harness.waitForResponse(1);
        const providerThreadId = (
          startRes.result as { providerThreadId: string }
        ).providerThreadId;

        harness.sendRequest(2, "turn/start", {
          threadId: scenario.threadId,
          providerThreadId,
          clientRequestId: "creq_23456789ae",
          input: [{ type: "text", text: "Do work" }],
          options: makeBaseOptions(),
        });
        const failTurnRes = await harness.waitForResponse(2);
        expect(failTurnRes.error).toBeUndefined();

        await waitForCondition(() =>
          harness.messages.some(
            (m) =>
              m.method === "thread/delta" &&
              (m.params as { deltas: { kind: string; status?: string }[] }).deltas.some(
                (d) => d.kind === "turn.boundary" && d.status === "failed",
              ),
          ),
        );

        const allDeltas = harness.messages
          .filter((m) => m.method === "thread/delta")
          .flatMap(
            (m) =>
              (m.params as { deltas: Record<string, unknown>[] }).deltas,
          );
        expect(allDeltas).toContainEqual(
          expect.objectContaining({
            kind: "provider.error",
            category: scenario.expectedCategory,
            errorInfo: {
              category: scenario.expectedCategory,
              httpStatusCode: scenario.expectedStatus,
              providerCode: null,
            },
            message: expect.stringContaining(scenario.message),
          }),
        );
        expect(allDeltas).toContainEqual(
          expect.objectContaining({
            kind: "turn.boundary",
            status: "failed",
            error: { message: expect.stringContaining(scenario.message) },
          }),
        );
      } finally {
        harness.restore();
      }
    }
  });

  it("kills only the timed-out child and settles the turn as failed on timeout", async () => {
    const killedIds: string[] = [];
    let callNum = 0;
    const spawnCodex: CodexStreamSpawner = () => {
      const id = `child_${++callNum}`;
      let resolveExit!: (exit: CodexStreamExit) => void;
      const done = new Promise<CodexStreamExit>((resolve) => {
        resolveExit = resolve;
      });
      return {
        done,
        kill: () => {
          killedIds.push(id);
          resolveExit({ exitCode: null, signal: "SIGTERM", stderr: "" });
        },
      };
    };

    const bridge = createCodexCloudBridge({ spawnCodex });
    const harness = experimental_createBridgeJsonRpcTestHarness((line) =>
      bridge.handleLine(line),
    );
    try {
      harness.sendRequest(1, "thread/start", {
        threadId: "thr_timeout",
        cwd: "/repo",
        options: makeBaseOptions(),
        instructionMode: "append",
      });
      const start1 = await harness.waitForResponse(1);
      harness.sendRequest(2, "thread/start", {
        threadId: "thr_other",
        cwd: "/repo",
        options: makeBaseOptions(),
        instructionMode: "append",
      });
      const start2 = await harness.waitForResponse(2);

      harness.sendRequest(3, "turn/start", {
        threadId: "thr_timeout",
        providerThreadId: (start1.result as { providerThreadId: string })
          .providerThreadId,
        clientRequestId: "creq_23456789af",
        input: [{ type: "text", text: "slow" }],
        options: makeBaseOptions({
          providerOptions: { timeoutMinutes: 0.0005 },
        }),
      });
      harness.sendRequest(4, "turn/start", {
        threadId: "thr_other",
        providerThreadId: (start2.result as { providerThreadId: string })
          .providerThreadId,
        clientRequestId: "creq_23456789ag",
        input: [{ type: "text", text: "still running" }],
        options: makeBaseOptions({
          providerOptions: { timeoutMinutes: 60 },
        }),
      });
      expect((await harness.waitForResponse(3)).error).toBeUndefined();
      expect((await harness.waitForResponse(4)).error).toBeUndefined();

      await waitForCondition(() =>
        harness.messages.some(
          (m) =>
            m.method === "thread/delta" &&
            (m.params as { threadId: string; deltas: { kind: string; status?: string }[] })
              .threadId === "thr_timeout" &&
            (m.params as { deltas: { kind: string; status?: string }[] }).deltas.some(
              (d) => d.kind === "turn.boundary" && d.status === "failed",
            ),
        ),
      );

      expect(killedIds).toEqual(["child_1"]);

      bridge.onClose?.();
      expect(killedIds).toEqual(["child_1", "child_2"]);
    } finally {
      harness.restore();
    }
  });

  it("fails the turn when codex exits 0 with no turn.completed or agent_message", async () => {
    const spawnCodex: CodexStreamSpawner = () => ({
      done: Promise.resolve({ exitCode: 0, signal: null, stderr: "" }),
      kill: () => {},
    });

    const bridge = createCodexCloudBridge({ spawnCodex });
    const harness = experimental_createBridgeJsonRpcTestHarness((line) =>
      bridge.handleLine(line),
    );
    try {
      harness.sendRequest(1, "thread/start", {
        threadId: "thr_silent",
        cwd: "/repo",
        options: makeBaseOptions(),
        instructionMode: "append",
      });
      const startRes = await harness.waitForResponse(1);
      const providerThreadId = (
        startRes.result as { providerThreadId: string }
      ).providerThreadId;

      harness.sendRequest(2, "turn/start", {
        threadId: "thr_silent",
        providerThreadId,
        clientRequestId: "creq_23456789ah",
        input: [{ type: "text", text: "Hello" }],
        options: makeBaseOptions(),
      });
      expect((await harness.waitForResponse(2)).error).toBeUndefined();

      await waitForCondition(() =>
        harness.messages.some(
          (m) =>
            m.method === "thread/delta" &&
            (m.params as { deltas: { kind: string; status?: string }[] }).deltas.some(
              (d) => d.kind === "turn.boundary" && d.status === "failed",
            ),
        ),
      );
    } finally {
      harness.restore();
    }
  });
});
