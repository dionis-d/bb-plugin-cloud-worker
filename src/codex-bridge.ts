import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  BRIDGE_JSON_RPC_ERRORS,
  BRIDGE_REQUEST_METHODS,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V2,
  THREAD_DELTA_GRAMMAR_V3,
  THREAD_DELTA_NOTIFICATION_METHOD,
  createBridgeIo,
  createBridgeLineHandler,
  experimental_buildProviderCliEnv,
  experimental_defineProviderBridge,
  initializeParamsSchema,
  isRecord,
  modelListParamsSchema,
  providerMaintenanceParamsSchema,
  runBridgeRequest,
  threadDiscardParamsSchema,
  threadResumeParamsSchema,
  threadStartParamsSchema,
  threadStopParamsSchema,
  turnStartParamsSchema,
  type AvailableModel,
  type PromptInput,
  type ProviderBridgeEntry,
  type ProviderHealthResult,
  type ThreadDelta,
} from "@get-bb/plugin-sdk/provider-bridge";
import {
  DEFAULT_CLOUD_WORKER_SETTINGS,
  buildCodexExecArgs,
  buildCodexResumeArgs,
  classifyCodexError,
  validateEffort,
  validateEnvId,
  validateModel,
  type EffortLevel,
} from "./cloud.ts";
import {
  defaultCodexStreamSpawner,
  resolveCodexCommand,
  type CodexStreamHandle,
  type CodexStreamSpawner,
} from "./codex.ts";
import {
  buildCodexCloudModels,
  createCustomCodexCloudModel,
} from "./codex-models.ts";

export interface CodexCloudBridgeDeps {
  spawnCodex?: CodexStreamSpawner;
  probeHealth?: (env: NodeJS.ProcessEnv) => Promise<ProviderHealthResult>;
  listModels?: () => AvailableModel[];
  writeLine?: (line: string) => void;
  randomId?: () => string;
}

interface ActiveTurnState {
  providerTurnId: string;
  handle: CodexStreamHandle | null;
  timer: ReturnType<typeof setTimeout> | null;
  settled: boolean;
}

interface ThreadSessionState {
  threadId: string;
  cwd: string;
  provisionalId: string;
  providerThreadId: string;
  codexSessionId: string | null;
  itemCounter: number;
  activeTurn: ActiveTurnState | null;
}

interface LocalProbeOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  spawnError?: Error;
}

const HEALTH_PROBE_TIMEOUT_MS = 5_000;
const ERROR_TAIL_CHARS = 1_500;
const SEMVER_PATTERN = /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/;

function runLocalCodexProbe(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<LocalProbeOutput> {
  const { command, prefixArgs } = resolveCodexCommand({ env });
  return new Promise((resolve) => {
    const child = spawn(command, [...prefixArgs, ...args], {
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (result: LocalProbeOutput) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish({ exitCode: null, stdout, stderr });
    }, HEALTH_PROBE_TIMEOUT_MS);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (error) => {
      finish({ exitCode: null, stdout, stderr, spawnError: error });
    });

    child.on("close", (code) => {
      finish({ exitCode: code, stdout, stderr });
    });
  });
}

export async function defaultProbeCodexHealth(
  env: NodeJS.ProcessEnv,
): Promise<ProviderHealthResult> {
  const versionRes = await runLocalCodexProbe(["--version"], env);
  const versionText = [versionRes.stdout, versionRes.stderr].join("\n").trim();
  if (versionRes.spawnError || (versionRes.exitCode !== 0 && !versionText)) {
    return {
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
        statusMessage: "Codex CLI (`codex`) was not found on PATH.",
      },
    };
  }

  const installedVersion =
    versionText.match(SEMVER_PATTERN)?.[1] ??
    versionText.split(/\r?\n/)[0]?.trim() ??
    null;

  const loginRes = await runLocalCodexProbe(["login", "status"], env);
  if (loginRes.spawnError) {
    return {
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
        statusMessage: loginRes.spawnError.message,
      },
    };
  }

  const loginText = [loginRes.stdout, loginRes.stderr].join("\n").trim();
  if (loginRes.exitCode !== 0 || /\bnot\s+logged\s+in\b/i.test(loginText)) {
    return {
      supported: true,
      health: {
        status: "unauthenticated",
        installedVersion,
        minimumSupportedVersion: null,
        canInstall: false,
        canUpdate: false,
        accountEmail: null,
        planLabel: null,
        loginCommand: "codex login",
        statusMessage:
          loginText || "Not logged in to Codex CLI. Run `codex login`.",
      },
    };
  }

  return {
    supported: true,
    health: {
      status: "ready",
      installedVersion,
      minimumSupportedVersion: null,
      canInstall: false,
      canUpdate: false,
      accountEmail: null,
      planLabel: /chatgpt/i.test(loginText) ? "ChatGPT" : null,
      loginCommand: "codex login",
      statusMessage: loginText || null,
    },
  };
}

function renderPromptInput(input: readonly PromptInput[]): string {
  const parts: string[] = [];
  for (const block of input) {
    switch (block.type) {
      case "text":
        if (block.text.length > 0) {
          parts.push(block.text);
        }
        break;
      case "localFile":
        parts.push(
          block.name
            ? `[Local file: ${block.name} (${block.path})]`
            : `[Local file: ${block.path}]`,
        );
        break;
      case "localImage":
        parts.push(`[Local image: ${block.path}]`);
        break;
      case "image":
        parts.push(`[Image: ${block.url}]`);
        break;
    }
  }
  return parts.join("\n\n");
}

function extractCodexEventError(event: Record<string, unknown>): string {
  if (typeof event.message === "string" && event.message.trim().length > 0) {
    return event.message.trim();
  }
  if (typeof event.error === "string" && event.error.trim().length > 0) {
    return event.error.trim();
  }
  if (isRecord(event.error)) {
    if (
      typeof event.error.message === "string" &&
      event.error.message.trim().length > 0
    ) {
      return event.error.message.trim();
    }
  }
  return event.type === "turn.failed" ? "Codex turn failed" : "Codex error";
}

function formatZodIssues(
  issues: readonly { path: readonly PropertyKey[]; message: string }[],
): string {
  return issues
    .map((issue) => {
      const path = issue.path.map(String).join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

export function createCodexCloudBridge(
  deps: CodexCloudBridgeDeps = {},
): ProviderBridgeEntry {
  const spawnCodex = deps.spawnCodex ?? defaultCodexStreamSpawner;
  const probeHealth = deps.probeHealth ?? defaultProbeCodexHealth;
  const listModelsOverride = deps.listModels;
  const randomId = deps.randomId ?? randomUUID;
  const io = createBridgeIo(
    deps.writeLine ? { write: deps.writeLine } : undefined,
  );

  const sessions = new Map<string, ThreadSessionState>();
  const resolvedSessionIds = new Map<string, string>();

  const emitIdentity = (threadId: string, providerThreadId: string) => {
    io.send({
      jsonrpc: "2.0",
      method: "thread/identity",
      params: {
        threadId,
        providerThreadId,
        sessionRestorable: true,
      },
    });
  };

  const emitDeltas = (threadId: string, deltas: ThreadDelta[]) => {
    io.send({
      jsonrpc: "2.0",
      method: THREAD_DELTA_NOTIFICATION_METHOD,
      params: {
        threadId,
        deltas,
      },
    });
  };

  const cancelTurnSilently = (session: ThreadSessionState) => {
    const turn = session.activeTurn;
    if (!turn || turn.settled) {
      session.activeTurn = null;
      return;
    }
    turn.settled = true;
    if (turn.timer !== null) {
      clearTimeout(turn.timer);
      turn.timer = null;
    }
    session.activeTurn = null;
    turn.handle?.kill();
  };

  const shutdownAll = () => {
    for (const session of sessions.values()) {
      cancelTurnSilently(session);
    }
    sessions.clear();
  };

  const handleRequest = async (request: {
    id: string | number;
    method: string;
    params: unknown;
  }): Promise<void> => {
    switch (request.method) {
      case BRIDGE_REQUEST_METHODS.initialize: {
        const parsed = initializeParamsSchema.safeParse(request.params);
        if (!parsed.success) {
          io.sendError(
            request.id,
            BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
            formatZodIssues(parsed.error.issues),
          );
          return;
        }
        io.sendResult(request.id, {
          protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
          capabilities: {
            approvalEnforcedBy: "provider",
            commands: { list: false },
            fork: "none",
            grammarVersions: [THREAD_DELTA_GRAMMAR_V2, THREAD_DELTA_GRAMMAR_V3],
            mcpServers: { http: false },
            sessionRestore: true,
            skills: { configure: false },
            steerMode: "queue",
            threadArchive: false,
            threadGoalClear: false,
            threadRename: false,
          },
        });
        return;
      }

      case BRIDGE_REQUEST_METHODS.providerHealth: {
        const parsed = providerMaintenanceParamsSchema.safeParse(
          request.params,
        );
        if (!parsed.success) {
          io.sendError(
            request.id,
            BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
            formatZodIssues(parsed.error.issues),
          );
          return;
        }
        const env = experimental_buildProviderCliEnv(parsed.data.envVars);
        const health = await probeHealth(env);
        io.sendResult(request.id, health);
        return;
      }

      case BRIDGE_REQUEST_METHODS.modelList: {
        const parsed = modelListParamsSchema.safeParse(request.params);
        if (!parsed.success) {
          io.sendError(
            request.id,
            BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
            formatZodIssues(parsed.error.issues),
          );
          return;
        }
        const rawProviderOptions = isRecord(parsed.data.providerOptions)
          ? parsed.data.providerOptions
          : undefined;
        const defaultModel =
          typeof rawProviderOptions?.defaultModel === "string"
            ? rawProviderOptions.defaultModel
            : undefined;
        const defaultEffort =
          typeof rawProviderOptions?.defaultEffort === "string"
            ? (rawProviderOptions.defaultEffort as EffortLevel)
            : undefined;
        const extraModels = Array.isArray(rawProviderOptions?.extraModels)
          ? rawProviderOptions.extraModels.filter(
              (entry): entry is string => typeof entry === "string",
            )
          : undefined;

        const models = listModelsOverride
          ? listModelsOverride()
          : buildCodexCloudModels({
              defaultModel,
              defaultEffort,
              extraModels,
            });

        const selectedOnlyModels: AvailableModel[] = [];
        if (typeof parsed.data.selectedModel === "string") {
          const trimmed = parsed.data.selectedModel.trim();
          if (trimmed.length > 0 && !models.some((m) => m.id === trimmed)) {
            try {
              selectedOnlyModels.push(createCustomCodexCloudModel(trimmed));
            } catch {}
          }
        }

        io.sendResult(request.id, {
          models,
          selectedOnlyModels,
        });
        return;
      }

      case BRIDGE_REQUEST_METHODS.threadStart: {
        const parsed = threadStartParamsSchema.safeParse(request.params);
        if (!parsed.success) {
          io.sendError(
            request.id,
            BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
            formatZodIssues(parsed.error.issues),
          );
          return;
        }
        const existing = sessions.get(parsed.data.threadId);
        if (existing) {
          cancelTurnSilently(existing);
        }
        const provisionalId = `pending:${randomId()}`;
        const session: ThreadSessionState = {
          threadId: parsed.data.threadId,
          cwd: parsed.data.cwd,
          provisionalId,
          providerThreadId: provisionalId,
          codexSessionId: null,
          itemCounter: 0,
          activeTurn: null,
        };
        sessions.set(session.threadId, session);
        emitIdentity(session.threadId, session.providerThreadId);
        io.sendResult(request.id, {
          providerThreadId: session.providerThreadId,
          sessionRestorable: true,
        });
        return;
      }

      case BRIDGE_REQUEST_METHODS.threadResume: {
        const parsed = threadResumeParamsSchema.safeParse(request.params);
        if (!parsed.success) {
          io.sendError(
            request.id,
            BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
            formatZodIssues(parsed.error.issues),
          );
          return;
        }
        const existing = sessions.get(parsed.data.threadId);
        if (existing) {
          cancelTurnSilently(existing);
        }

        const requestedId = parsed.data.providerThreadId;
        let codexSessionId: string | null = null;
        let providerThreadId = requestedId;
        if (requestedId.startsWith("pending:")) {
          const mapped = resolvedSessionIds.get(requestedId);
          if (mapped) {
            codexSessionId = mapped;
            providerThreadId = mapped;
          }
        } else {
          codexSessionId = requestedId;
        }

        const session: ThreadSessionState = {
          threadId: parsed.data.threadId,
          cwd: parsed.data.cwd,
          provisionalId: requestedId,
          providerThreadId,
          codexSessionId,
          itemCounter: 0,
          activeTurn: null,
        };
        sessions.set(session.threadId, session);
        emitIdentity(session.threadId, session.providerThreadId);
        io.sendResult(request.id, {
          providerThreadId: session.providerThreadId,
          sessionRestorable: true,
        });
        return;
      }

      case BRIDGE_REQUEST_METHODS.turnStart: {
        const parsed = turnStartParamsSchema.safeParse(request.params);
        if (!parsed.success) {
          io.sendError(
            request.id,
            BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
            formatZodIssues(parsed.error.issues),
          );
          return;
        }

        const session = sessions.get(parsed.data.threadId);
        if (!session) {
          io.sendError(
            request.id,
            BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
            `Unknown thread session: ${parsed.data.threadId}`,
          );
          return;
        }
        if (session.activeTurn && !session.activeTurn.settled) {
          io.sendError(
            request.id,
            BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
            `Thread ${parsed.data.threadId} already has an active turn`,
          );
          return;
        }

        const providerOptions = parsed.data.options.providerOptions;
        let model: string;
        let effort: EffortLevel;
        let envId: string | null = null;
        let timeoutMs: number;
        try {
          model = validateModel(
            parsed.data.options.model ??
              DEFAULT_CLOUD_WORKER_SETTINGS.codexStandardModel,
          );
          effort = validateEffort(
            parsed.data.options.reasoningLevel ??
              DEFAULT_CLOUD_WORKER_SETTINGS.codexStandardEffort,
          );
          const rawEnvId = providerOptions?.codexEnvId;
          if (rawEnvId !== undefined && rawEnvId !== null) {
            if (typeof rawEnvId !== "string") {
              throw new Error("codexEnvId must be a string");
            }
            const validated = validateEnvId(rawEnvId);
            envId = validated.length > 0 ? validated : null;
          }
          const rawTimeout = providerOptions?.timeoutMinutes;
          if (rawTimeout === undefined || rawTimeout === null) {
            timeoutMs = DEFAULT_CLOUD_WORKER_SETTINGS.timeoutMinutes * 60_000;
          } else if (
            typeof rawTimeout !== "number" ||
            !Number.isFinite(rawTimeout) ||
            rawTimeout <= 0
          ) {
            throw new Error("timeoutMinutes must be a positive number");
          } else {
            timeoutMs = rawTimeout * 60_000;
          }
        } catch (error) {
          io.sendError(
            request.id,
            BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
            error instanceof Error ? error.message : String(error),
          );
          return;
        }

        let promptText = renderPromptInput(parsed.data.input);
        const extraRules =
          typeof providerOptions?.extraRules === "string"
            ? providerOptions.extraRules.trim()
            : "";
        if (
          session.codexSessionId === null &&
          extraRules.length > 0 &&
          !promptText.startsWith("Rules from the coordinator.")
        ) {
          promptText = `Rules from the coordinator.\n${extraRules}\n\n${promptText}`;
        }

        const args =
          session.codexSessionId === null
            ? buildCodexExecArgs({
                cwd: session.cwd,
                model,
                effort,
                envId,
              })
            : buildCodexResumeArgs({
                sessionId: session.codexSessionId,
                model,
                effort,
              });

        const providerTurnId = `turn_${randomId()}`;
        emitDeltas(session.threadId, [
          {
            kind: "input.accepted",
            clientRequestId: parsed.data.clientRequestId,
            providerTurnId,
          },
          {
            kind: "turn.open",
            providerTurnId,
          },
        ]);
        io.sendResult(request.id, { threadId: session.threadId });

        let codexError: string | null = null;
        let sawTurnCompleted = false;
        let sawAgentMessage = false;
        const activeTurn: ActiveTurnState = {
          providerTurnId,
          handle: null,
          timer: null,
          settled: false,
        };
        session.activeTurn = activeTurn;

        const settleTurn = (failureMessage: string | null) => {
          if (activeTurn.settled) return;
          activeTurn.settled = true;
          if (activeTurn.timer !== null) {
            clearTimeout(activeTurn.timer);
            activeTurn.timer = null;
          }
          if (session.activeTurn === activeTurn) {
            session.activeTurn = null;
          }
          if (failureMessage !== null) {
            const classified = classifyCodexError(failureMessage);
            emitDeltas(session.threadId, [
              {
                kind: "provider.error",
                category: classified.category,
                errorInfo: {
                  category: classified.category,
                  httpStatusCode: classified.httpStatusCode,
                  providerCode: null,
                },
                message: failureMessage,
                providerTurnId,
              },
              {
                kind: "turn.boundary",
                status: "failed",
                providerTurnId,
                error: { message: failureMessage },
              },
            ]);
          } else {
            emitDeltas(session.threadId, [
              {
                kind: "turn.boundary",
                status: "completed",
                providerTurnId,
              },
            ]);
          }
        };

        let handle: CodexStreamHandle;
        try {
          handle = spawnCodex({
            args,
            stdinText: promptText,
            cwd: session.cwd,
            env: experimental_buildProviderCliEnv(parsed.data.options.envVars),
            onStdoutLine: (rawLine) => {
              if (activeTurn.settled) return;
              const line = rawLine.trim();
              if (!line.startsWith("{")) return;
              let parsedLine: unknown;
              try {
                parsedLine = JSON.parse(line);
              } catch {
                return;
              }
              if (!isRecord(parsedLine)) return;

              switch (parsedLine.type) {
                case "thread.started": {
                  if (
                    typeof parsedLine.thread_id === "string" &&
                    parsedLine.thread_id.length > 0
                  ) {
                    session.codexSessionId = parsedLine.thread_id;
                    session.providerThreadId = parsedLine.thread_id;
                    resolvedSessionIds.set(
                      session.provisionalId,
                      parsedLine.thread_id,
                    );
                    emitIdentity(session.threadId, parsedLine.thread_id);
                  }
                  break;
                }
                case "item.completed": {
                  if (
                    isRecord(parsedLine.item) &&
                    parsedLine.item.type === "agent_message" &&
                    typeof parsedLine.item.text === "string"
                  ) {
                    sawAgentMessage = true;
                    const providerItemId = `${providerTurnId}:msg_${++session.itemCounter}`;
                    emitDeltas(session.threadId, [
                      {
                        kind: "item.open",
                        providerTurnId,
                        key: { providerItemId },
                        item: { type: "agentMessage", text: "" },
                      },
                      {
                        kind: "item.close",
                        providerTurnId,
                        key: { providerItemId },
                        status: "completed",
                        item: {
                          type: "agentMessage",
                          text: parsedLine.item.text,
                        },
                      },
                    ]);
                  }
                  break;
                }
                case "turn.completed": {
                  sawTurnCompleted = true;
                  break;
                }
                case "error":
                case "turn.failed": {
                  codexError = extractCodexEventError(parsedLine);
                  break;
                }
                default:
                  break;
              }
            },
          });
        } catch (error) {
          settleTurn(error instanceof Error ? error.message : String(error));
          return;
        }

        activeTurn.handle = handle;

        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
          activeTurn.timer = setTimeout(() => {
            if (activeTurn.settled) return;
            handle.kill();
            settleTurn(
              `Codex Cloud timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s`,
            );
          }, timeoutMs);
        }

        void handle.done.then((exit) => {
          if (activeTurn.settled) return;
          if (exit.spawnError || exit.exitCode !== 0 || codexError !== null) {
            const detail = [
              codexError,
              exit.spawnError?.message,
              exit.stderr.trim().slice(-ERROR_TAIL_CHARS),
            ]
              .filter((part): part is string => Boolean(part && part.length > 0))
              .join("\n");
            settleTurn(
              detail ||
                `Codex Cloud exited with code ${exit.exitCode ?? "unknown"}`,
            );
            return;
          }
          if (!sawTurnCompleted && !sawAgentMessage) {
            const stderrTail = exit.stderr.trim().slice(-ERROR_TAIL_CHARS);
            settleTurn(
              stderrTail
                ? `Codex Cloud exited without producing a turn completion:\n${stderrTail}`
                : "Codex Cloud exited without producing a turn completion or response.",
            );
            return;
          }
          settleTurn(null);
        });
        return;
      }

      case BRIDGE_REQUEST_METHODS.threadStop: {
        const parsed = threadStopParamsSchema.safeParse(request.params);
        if (!parsed.success) {
          io.sendError(
            request.id,
            BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
            formatZodIssues(parsed.error.issues),
          );
          return;
        }
        const session = sessions.get(parsed.data.threadId);
        if (parsed.data.intent === "interrupt") {
          if (session?.activeTurn && !session.activeTurn.settled) {
            const turn = session.activeTurn;
            turn.settled = true;
            if (turn.timer !== null) {
              clearTimeout(turn.timer);
              turn.timer = null;
            }
            session.activeTurn = null;
            turn.handle?.kill();
            emitDeltas(session.threadId, [
              {
                kind: "turn.boundary",
                providerTurnId: turn.providerTurnId,
                status: "interrupted",
              },
            ]);
          }
          io.sendResult(request.id, { ok: true });
          return;
        }

        if (session) {
          cancelTurnSilently(session);
          sessions.delete(parsed.data.threadId);
        }
        io.sendResult(request.id, { ok: true });
        return;
      }

      case BRIDGE_REQUEST_METHODS.threadDiscard: {
        const parsed = threadDiscardParamsSchema.safeParse(request.params);
        if (!parsed.success) {
          io.sendError(
            request.id,
            BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
            formatZodIssues(parsed.error.issues),
          );
          return;
        }
        const session = sessions.get(parsed.data.threadId);
        if (session) {
          cancelTurnSilently(session);
          sessions.delete(parsed.data.threadId);
        }
        io.sendResult(request.id, { ok: true });
        return;
      }

      default: {
        io.sendError(
          request.id,
          BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND,
          `Unknown method: ${request.method}`,
        );
      }
    }
  };

  const handleLine = createBridgeLineHandler({
    handleParsedMessage(message: unknown) {
      if (!isRecord(message)) return;
      if (typeof message.method !== "string") {
        return;
      }
      if (typeof message.id !== "string" && typeof message.id !== "number") {
        return;
      }
      runBridgeRequest({
        request: {
          id: message.id,
          method: message.method,
          params: message.params ?? {},
        },
        handleRequest,
        sendError: io.sendError,
      });
    },
  });

  return experimental_defineProviderBridge({
    handleLine,
    onClose: shutdownAll,
    onSigterm: shutdownAll,
    onSigint: shutdownAll,
  });
}
