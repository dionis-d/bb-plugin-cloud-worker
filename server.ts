import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  DEFAULT_CLOUD_WORKER_SETTINGS,
  EFFORT_LEVELS,
  TASK_TIERS,
  buildCloudCommand,
  buildRelayPrompt,
  buildTaskDocument,
  isInteractivePrompt,
  parseCloudSessionOutput,
  resolveExecution,
  validateBranch,
  validateEffort,
  validateModel,
  validateSessionName,
  type CloudRun,
  type CloudWorkerSettings,
  type EffortLevel,
  type TaskMode,
  type TaskTier,
} from "./src/cloud.ts";
import { createGitInspector, type GitInspector } from "./src/git.ts";
import { listRuns, saveRun } from "./src/runs.ts";

export interface CloudWorkerPluginDeps {
  git?: GitInspector;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  platform?: NodeJS.Platform;
  tempDir?: () => string;
  now?: () => Date;
  pollAttempts?: number;
  pollDelayMs?: number;
}

const DEFAULT_POLL_ATTEMPTS = 45;
const DEFAULT_POLL_DELAY_MS = 2_000;
const TERMINAL_TAIL_BYTES = 8_192;
const ERROR_OUTPUT_TAIL_CHARS = 1_500;

const modelSettingSchema = z.string().superRefine((value, ctx) => {
  try {
    validateModel(value);
  } catch (error) {
    ctx.addIssue({
      code: "custom",
      message: error instanceof Error ? error.message : "Invalid model",
    });
  }
});

const effortSettingSchema = z.string().superRefine((value, ctx) => {
  try {
    validateEffort(value);
  } catch (error) {
    ctx.addIssue({
      code: "custom",
      message: error instanceof Error ? error.message : "Invalid effort level",
    });
  }
});

const EFFORT_OPTION_LABELS: Record<EffortLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("aborted"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function toInvalidValueError(error: unknown): PluginCliError {
  if (error instanceof PluginCliError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new PluginCliError(message, { code: "invalid_value" });
}

function parseMode(options: {
  branch?: string;
  "read-only": boolean;
}): TaskMode {
  if (options["read-only"]) {
    return { kind: "read-only" };
  }
  if (!options.branch) {
    throw new PluginCliError("pass either --branch <name> or --read-only", {
      code: "missing_required",
    });
  }
  try {
    return { kind: "branch", branch: validateBranch(options.branch) };
  } catch (error) {
    throw toInvalidValueError(error);
  }
}

function normalizeRepoPath(repoRoot: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? repoRoot.replaceAll("/", "\\") : repoRoot;
}

function resolvePathForPlatform(
  targetPath: string,
  baseDir: string,
  platform: NodeJS.Platform,
): string {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  return pathApi.isAbsolute(targetPath)
    ? targetPath
    : pathApi.resolve(baseDir, targetPath);
}

async function resolveInvokingContext(
  bb: BbPluginApi,
  threadId: string | undefined,
  signal: AbortSignal | undefined,
): Promise<{
  hostId: string;
  parentThreadId: string | null;
  relayThreadId: string | null;
}> {
  let parentThreadId: string | null = threadId ?? null;
  let relayThreadId: string | null = null;

  if (threadId) {
    const thread = await bb.sdk.threads.get({ threadId, signal });
    if (thread.parentThreadId && thread.originPluginId === "cloud-worker") {
      parentThreadId = thread.parentThreadId;
      relayThreadId = threadId;
    }
    if (thread.environmentId) {
      const env = await bb.sdk.environments.get({
        environmentId: thread.environmentId,
        signal,
      });
      return { hostId: env.hostId, parentThreadId, relayThreadId };
    }
  }

  const sysConfig = await bb.sdk.system.config({ signal });
  if (sysConfig.primaryHostId) {
    return {
      hostId: sysConfig.primaryHostId,
      parentThreadId,
      relayThreadId,
    };
  }

  throw new PluginCliError("could not resolve the invoking host", {
    code: "host_not_found",
    hint: "Run from a BB thread with an environment or ensure the server primary host is enrolled.",
  });
}

function formatConfigText(config: CloudWorkerSettings): string {
  return [
    `standardModel: ${config.standardModel}`,
    `standardEffort: ${config.standardEffort}`,
    `heavyModel: ${config.heavyModel}`,
    `heavyEffort: ${config.heavyEffort}`,
    `relayModel: ${config.relayModel}`,
    `relayEffort: ${config.relayEffort}`,
    `pollIntervalSeconds: ${config.pollIntervalSeconds}`,
    `timeoutMinutes: ${config.timeoutMinutes}`,
    `extraRules: ${config.extraRules ? JSON.stringify(config.extraRules) : "(none)"}`,
  ].join("\n");
}

function formatRunsText(runs: CloudRun[]): string {
  if (runs.length === 0) {
    return "No cloud worker runs recorded.";
  }
  return runs
    .map((run) => {
      const target = run.branch ?? "read-only";
      return `${run.startedAt}  ${run.sessionId}  ${run.name}  ${run.tier}/${run.model}/${run.effort}  ${target}  ${run.url}`;
    })
    .join("\n");
}

export function createPlugin(deps: CloudWorkerPluginDeps = {}) {
  const inspectGit = deps.git ?? createGitInspector();
  const sleep = deps.sleep ?? defaultSleep;
  const platform = deps.platform ?? process.platform;
  const getTempDir = deps.tempDir ?? tmpdir;
  const now = deps.now ?? (() => new Date());
  const pollAttempts = deps.pollAttempts ?? DEFAULT_POLL_ATTEMPTS;
  const pollDelayMs = deps.pollDelayMs ?? DEFAULT_POLL_DELAY_MS;

  return async function plugin(bb: BbPluginApi): Promise<void> {
    const settings = bb.settings.define({
      standardModel: {
        type: "string",
        label: "Standard model",
        description:
          "Default Claude model for standard tasks (lint, tests, builds, straightforward fixes).",
        default: DEFAULT_CLOUD_WORKER_SETTINGS.standardModel,
        experimental_schema: modelSettingSchema,
      },
      standardEffort: {
        type: "select",
        label: "Standard effort",
        description: "Default reasoning effort for standard tasks.",
        options: [...EFFORT_LEVELS],
        experimental_optionLabels: EFFORT_OPTION_LABELS,
        default: DEFAULT_CLOUD_WORKER_SETTINGS.standardEffort,
        experimental_schema: effortSettingSchema,
      },
      heavyModel: {
        type: "string",
        label: "Heavy model",
        description:
          "Default Claude model for heavy tasks (complex debugging, multi-file refactors, architecture).",
        default: DEFAULT_CLOUD_WORKER_SETTINGS.heavyModel,
        experimental_schema: modelSettingSchema,
      },
      heavyEffort: {
        type: "select",
        label: "Heavy effort",
        description: "Default reasoning effort for heavy tasks.",
        options: [...EFFORT_LEVELS],
        experimental_optionLabels: EFFORT_OPTION_LABELS,
        default: DEFAULT_CLOUD_WORKER_SETTINGS.heavyEffort,
        experimental_schema: effortSettingSchema,
      },
      relayModel: {
        type: "string",
        label: "Relay child model",
        description:
          "Claude Code model for relay child threads started by `bb cloud-worker spawn`.",
        default: DEFAULT_CLOUD_WORKER_SETTINGS.relayModel,
        experimental_schema: modelSettingSchema,
      },
      relayEffort: {
        type: "select",
        label: "Relay child effort",
        description: "Reasoning effort for relay child threads.",
        options: [...EFFORT_LEVELS],
        experimental_optionLabels: EFFORT_OPTION_LABELS,
        default: DEFAULT_CLOUD_WORKER_SETTINGS.relayEffort,
        experimental_schema: effortSettingSchema,
      },
      pollIntervalSeconds: {
        type: "number",
        label: "Poll interval (seconds)",
        description: "Seconds between event polls in relay child threads (15 to 600).",
        default: DEFAULT_CLOUD_WORKER_SETTINGS.pollIntervalSeconds,
        experimental_schema: z
          .number()
          .int("Poll interval must be a whole number of seconds")
          .min(15, "Poll interval must be at least 15 seconds")
          .max(600, "Poll interval must be at most 600 seconds"),
      },
      timeoutMinutes: {
        type: "number",
        label: "Timeout (minutes)",
        description: "Maximum minutes a relay child waits before stopping (1 to 360).",
        default: DEFAULT_CLOUD_WORKER_SETTINGS.timeoutMinutes,
        experimental_schema: z
          .number()
          .int("Timeout must be a whole number of minutes")
          .min(1, "Timeout must be at least 1 minute")
          .max(360, "Timeout must be at most 360 minutes"),
      },
      extraRules: {
        type: "string",
        label: "Extra coordinator rules",
        description:
          "Additional rules appended after the mandatory safety rules in every cloud task (max 4096 characters).",
        default: DEFAULT_CLOUD_WORKER_SETTINGS.extraRules,
        experimental_multiline: true,
        experimental_schema: z
          .string()
          .max(4096, "Extra rules must be at most 4096 characters"),
      },
    });

    async function readSettings(): Promise<CloudWorkerSettings> {
      const raw = await settings.get();
      return {
        standardModel: raw.standardModel,
        standardEffort: validateEffort(raw.standardEffort),
        heavyModel: raw.heavyModel,
        heavyEffort: validateEffort(raw.heavyEffort),
        relayModel: raw.relayModel,
        relayEffort: validateEffort(raw.relayEffort),
        pollIntervalSeconds: raw.pollIntervalSeconds,
        timeoutMinutes: raw.timeoutMinutes,
        extraRules: raw.extraRules,
      };
    }

    bb.cli.register(
      defineCli({
        name: "cloud-worker",
        summary: "Configure and run Claude Cloud worker sessions and relay child threads",
        commands: {
          config: cliCommand({
            summary: "Show the current effective Cloud Worker settings",
            options: {
              json: {
                type: "boolean",
                description: "Emit machine-readable JSON.",
              },
            },
            async run({ options }) {
              const current = await readSettings();
              const stdout = options.json
                ? `${JSON.stringify(current, null, 2)}\n`
                : `${formatConfigText(current)}\n`;
              return { exitCode: 0, stdout };
            },
          }),

          start: cliCommand({
            summary: "Start a Claude Cloud session directly in a BB terminal",
            options: {
              "task-file": {
                type: "string",
                required: true,
                description: "Path to the task Markdown file on the invoking host.",
              },
              name: {
                type: "string",
                required: true,
                description: "Short session name (letters, digits, - and _).",
              },
              branch: {
                type: "string",
                description:
                  "Feature branch the cloud session may push to (never master or main).",
              },
              "read-only": {
                type: "boolean",
                description:
                  "Run without changing, committing, or pushing any branch.",
              },
              tier: {
                type: "enum",
                values: TASK_TIERS,
                default: "standard",
                description: "Task tier selecting default model and effort.",
              },
              model: {
                type: "string",
                description: "Override the tier default Claude model.",
              },
              effort: {
                type: "enum",
                values: EFFORT_LEVELS,
                description: "Override the tier default reasoning effort.",
              },
              cwd: {
                type: "string",
                description:
                  "Repository directory path (defaults to the caller working directory).",
              },
              "dry-run": {
                type: "boolean",
                description:
                  "Preview resolved task and command without creating a terminal or saving a run.",
              },
              json: {
                type: "boolean",
                description: "Emit machine-readable JSON.",
              },
            },
            constraints: [
              { kind: "exactly-one", options: ["branch", "read-only"] },
            ],
            async run({ options }, ctx) {
              const currentSettings = await readSettings();

              let name: string;
              let resolved: ReturnType<typeof resolveExecution>;
              const mode = parseMode({
                branch: options.branch,
                "read-only": options["read-only"],
              });

              try {
                name = validateSessionName(options.name);
                resolved = resolveExecution(currentSettings, {
                  tier: options.tier as TaskTier,
                  model: options.model,
                  effort: options.effort as EffortLevel | undefined,
                });
              } catch (error) {
                throw toInvalidValueError(error);
              }

              const targetCwd = options.cwd ?? ctx.cwd;
              if (!targetCwd) {
                throw new PluginCliError("repository directory is required", {
                  code: "missing_required",
                  hint: "Pass --cwd <path> or run from inside a repository.",
                });
              }

              const { hostId, parentThreadId, relayThreadId } =
                await resolveInvokingContext(bb, ctx.threadId, ctx.signal);
              const resolvedTaskPath = resolvePathForPlatform(
                options["task-file"],
                targetCwd,
                platform,
              );

              const file = await bb.sdk.files.read({
                hostId,
                path: resolvedTaskPath,
                signal: ctx.signal,
              });
              const taskBody =
                file.contentEncoding === "base64"
                  ? Buffer.from(file.content, "base64").toString("utf8")
                  : file.content;

              const gitState = await inspectGit(targetCwd, ctx.signal);
              if (!gitState.pushedToRemote) {
                throw new PluginCliError(
                  `commit ${gitState.commit} is not on any remote branch`,
                  {
                    code: "unpushed_commit",
                    hint: "Push the current commit first: the cloud session clones from GitHub.",
                  },
                );
              }

              const repoPath = normalizeRepoPath(gitState.repoRoot, platform);
              const pathApi = platform === "win32" ? path.win32 : path.posix;

              let taskDocument: string;
              let tempTaskPath: string;
              let command: string;
              try {
                taskDocument = buildTaskDocument({
                  mode,
                  taskBody,
                  extraRules: currentSettings.extraRules,
                });
                const fileName = options["dry-run"]
                  ? "bb-cloud-worker-task.md"
                  : `bb-cloud-worker-${randomUUID()}.md`;
                tempTaskPath = pathApi.join(getTempDir(), fileName);
                command = buildCloudCommand({
                  cwd: repoPath,
                  taskFile: tempTaskPath,
                  name,
                  model: resolved.model,
                  effort: resolved.effort,
                  platform,
                });
              } catch (error) {
                throw toInvalidValueError(error);
              }

              if (options["dry-run"]) {
                const payload = {
                  dryRun: true,
                  cwd: repoPath,
                  commit: gitState.commit,
                  dirty: gitState.dirty,
                  tier: resolved.tier,
                  model: resolved.model,
                  effort: resolved.effort,
                  branch: mode.kind === "branch" ? mode.branch : null,
                  command,
                  task: taskDocument,
                };
                const stdout = options.json
                  ? `${JSON.stringify(payload, null, 2)}\n`
                  : `Dry run (${resolved.tier}: ${resolved.model} / ${resolved.effort})\nCommand: ${command}\n`;
                return { exitCode: 0, stdout };
              }

              let terminalId: string | undefined;
              let tempFileWritten = false;
              let lastOutput = "";
              let parsedSession: ReturnType<typeof parseCloudSessionOutput>;
              let hitInteractivePrompt = false;

              try {
                await bb.sdk.files.write({
                  hostId,
                  path: tempTaskPath,
                  content: taskDocument,
                  createParents: true,
                });
                tempFileWritten = true;

                const scope = ctx.threadId
                  ? ({ kind: "thread", threadId: ctx.threadId } as const)
                  : ({
                      kind: "host_path",
                      hostId,
                      cwd: repoPath,
                    } as const);

                const terminal = await bb.sdk.terminals.create({
                  cols: 120,
                  rows: 32,
                  scope,
                  title: `cloud ${name}`,
                });
                terminalId = terminal.id;

                await bb.sdk.terminals.input({
                  terminalId,
                  dataBase64: Buffer.from(`${command}\r`, "utf8").toString(
                    "base64",
                  ),
                });

                for (let attempt = 0; attempt < pollAttempts; attempt += 1) {
                  if (ctx.signal?.aborted) {
                    throw new PluginCliError("cloud session start cancelled", {
                      code: "aborted",
                    });
                  }

                  try {
                    await sleep(pollDelayMs, ctx.signal);
                  } catch {
                    throw new PluginCliError("cloud session start cancelled", {
                      code: "aborted",
                    });
                  }

                  const outputRes = await bb.sdk.terminals.output({
                    terminalId,
                    tailBytes: TERMINAL_TAIL_BYTES,
                    signal: ctx.signal,
                  });
                  lastOutput = outputRes.chunks
                    .map((chunk) =>
                      Buffer.from(chunk.dataBase64, "base64").toString("utf8"),
                    )
                    .join("");

                  parsedSession = parseCloudSessionOutput(lastOutput);
                  if (parsedSession) {
                    break;
                  }
                  if (isInteractivePrompt(lastOutput)) {
                    hitInteractivePrompt = true;
                    break;
                  }
                  if (
                    outputRes.status === "exited" ||
                    outputRes.status === "disconnected"
                  ) {
                    break;
                  }
                }
              } finally {
                if (terminalId) {
                  try {
                    await bb.sdk.terminals.close({
                      terminalId,
                      mode: "force",
                    });
                  } catch (error) {
                    bb.log.warn(
                      `failed to close terminal ${terminalId}: ${
                        error instanceof Error ? error.message : String(error)
                      }`,
                    );
                  }
                }
                if (tempFileWritten) {
                  try {
                    await bb.sdk.files.remove({ hostId, path: tempTaskPath });
                  } catch (error) {
                    bb.log.warn(
                      `failed to remove temp task file ${tempTaskPath}: ${
                        error instanceof Error ? error.message : String(error)
                      }`,
                    );
                  }
                }
              }

              if (hitInteractivePrompt) {
                throw new PluginCliError(
                  `cloud session start stopped at an interactive prompt:\n${lastOutput.slice(-ERROR_OUTPUT_TAIL_CHARS)}`,
                  {
                    code: "interactive_prompt",
                    hint: "Answer the trust or confirmation prompt manually in a terminal, then retry.",
                  },
                );
              }

              if (!parsedSession) {
                throw new PluginCliError(
                  `no cloud session was created. Terminal output:\n${lastOutput.slice(-ERROR_OUTPUT_TAIL_CHARS)}`,
                  {
                    code: "session_not_created",
                  },
                );
              }

              const run: CloudRun = {
                sessionId: parsedSession.sessionId,
                url: parsedSession.url,
                name,
                repoPath,
                commit: gitState.commit,
                branch: mode.kind === "branch" ? mode.branch : null,
                tier: resolved.tier,
                model: resolved.model,
                effort: resolved.effort,
                parentThreadId,
                relayThreadId,
                startedAt: now().toISOString(),
              };

              await saveRun(bb.storage.kv, run);

              const resultPayload = {
                ...run,
                notes: parsedSession.notes,
                uncommittedChangesNotSent: gitState.dirty,
              };
              const stdout = options.json
                ? `${JSON.stringify(resultPayload, null, 2)}\n`
                : `Started cloud session ${run.sessionId} (${run.tier}: ${run.model} / ${run.effort})\n${run.url}\n`;
              return { exitCode: 0, stdout };
            },
          }),

          spawn: cliCommand({
            summary:
              "Spawn a visible Claude Code relay child thread that starts and polls a cloud session",
            options: {
              "task-file": {
                type: "string",
                required: true,
                description: "Path to the task Markdown file.",
              },
              name: {
                type: "string",
                required: true,
                description: "Short session name (letters, digits, - and _).",
              },
              branch: {
                type: "string",
                description:
                  "Feature branch the cloud session may push to (never master or main).",
              },
              "read-only": {
                type: "boolean",
                description:
                  "Run without changing, committing, or pushing any branch.",
              },
              tier: {
                type: "enum",
                values: TASK_TIERS,
                default: "standard",
                description: "Task tier selecting default model and effort.",
              },
              model: {
                type: "string",
                description: "Override the tier default Claude model.",
              },
              effort: {
                type: "enum",
                values: EFFORT_LEVELS,
                description: "Override the tier default reasoning effort.",
              },
              cwd: {
                type: "string",
                description:
                  "Repository directory path (defaults to the caller working directory or parent environment path).",
              },
              "parent-thread": {
                type: "string",
                description:
                  "Parent thread id (defaults to the invoking BB thread).",
              },
              timeout: {
                type: "integer",
                min: 1,
                max: 360,
                description:
                  "Override relay timeout in minutes (1 to 360).",
              },
              "dry-run": {
                type: "boolean",
                description:
                  "Preview the relay spawn payload without spawning a child thread.",
              },
              json: {
                type: "boolean",
                description: "Emit machine-readable JSON.",
              },
            },
            constraints: [
              { kind: "exactly-one", options: ["branch", "read-only"] },
            ],
            async run({ options }, ctx) {
              const currentSettings = await readSettings();
              const mode = parseMode({
                branch: options.branch,
                "read-only": options["read-only"],
              });

              let name: string;
              let resolved: ReturnType<typeof resolveExecution>;
              let relayModel: string;
              let relayEffort: EffortLevel;
              try {
                name = validateSessionName(options.name);
                resolved = resolveExecution(currentSettings, {
                  tier: options.tier as TaskTier,
                  model: options.model,
                  effort: options.effort as EffortLevel | undefined,
                });
                relayModel = validateModel(currentSettings.relayModel);
                relayEffort = validateEffort(currentSettings.relayEffort);
              } catch (error) {
                throw toInvalidValueError(error);
              }

              const parentThreadId = options["parent-thread"] ?? ctx.threadId;
              if (!parentThreadId) {
                throw new PluginCliError("parent thread id is required", {
                  code: "missing_required",
                  hint: "Pass --parent-thread <threadId> or run from inside a BB thread.",
                });
              }

              const parentThread = await bb.sdk.threads.get({
                threadId: parentThreadId,
                signal: ctx.signal,
              });

              let repoDir = options.cwd ?? ctx.cwd;
              if (!repoDir && parentThread.environmentId) {
                const env = await bb.sdk.environments.get({
                  environmentId: parentThread.environmentId,
                  signal: ctx.signal,
                });
                repoDir = env.path ?? undefined;
              }
              if (!repoDir) {
                throw new PluginCliError("repository directory is required", {
                  code: "missing_required",
                  hint: "Pass --cwd <path> or run from inside a repository.",
                });
              }

              const timeoutMinutes =
                options.timeout ?? currentSettings.timeoutMinutes;
              const resolvedTaskFile = resolvePathForPlatform(
                options["task-file"],
                ctx.cwd ?? repoDir,
                platform,
              );
              const prompt = buildRelayPrompt({
                repoDir,
                taskFile: resolvedTaskFile,
                name,
                mode,
                tier: resolved.tier,
                model: resolved.model,
                effort: resolved.effort,
                pollIntervalSeconds: currentSettings.pollIntervalSeconds,
                timeoutMinutes,
              });

              const environment = parentThread.environmentId
                ? ({
                    type: "reuse",
                    environmentId: parentThread.environmentId,
                  } as const)
                : ({ type: "project-default" } as const);

              const spawnArgs = {
                projectId: parentThread.projectId,
                environment,
                providerId: "claude-code",
                model: relayModel,
                reasoningLevel: relayEffort,
                permissionMode: "auto" as const,
                parentThreadId,
                visibility: "visible" as const,
                title: `Cloud relay: ${name}`,
                prompt,
              };

              if (options["dry-run"]) {
                const payload = {
                  dryRun: true,
                  tier: resolved.tier,
                  model: resolved.model,
                  effort: resolved.effort,
                  branch: mode.kind === "branch" ? mode.branch : null,
                  pollIntervalSeconds: currentSettings.pollIntervalSeconds,
                  timeoutMinutes,
                  spawn: spawnArgs,
                };
                const stdout = options.json
                  ? `${JSON.stringify(payload, null, 2)}\n`
                  : `Dry run relay spawn: ${spawnArgs.title} (${relayModel} / ${relayEffort})\n`;
                return { exitCode: 0, stdout };
              }

              const relayThread = await bb.sdk.threads.spawn(spawnArgs);

              const resultPayload = {
                relayThreadId: relayThread.id,
                parentThreadId,
                title: spawnArgs.title,
                tier: resolved.tier,
                model: resolved.model,
                effort: resolved.effort,
                relayModel,
                relayEffort,
                branch: mode.kind === "branch" ? mode.branch : null,
                pollIntervalSeconds: currentSettings.pollIntervalSeconds,
                timeoutMinutes,
              };
              const stdout = options.json
                ? `${JSON.stringify(resultPayload, null, 2)}\n`
                : `Spawned relay thread ${relayThread.id} (${spawnArgs.title})\n`;
              return { exitCode: 0, stdout };
            },
          }),

          list: cliCommand({
            summary: "List recorded Claude Cloud worker runs newest first",
            options: {
              limit: {
                type: "integer",
                min: 1,
                max: 100,
                default: 20,
                description: "Maximum number of runs to return (1 to 100).",
              },
              json: {
                type: "boolean",
                description: "Emit machine-readable JSON.",
              },
            },
            async run({ options }) {
              const runs = await listRuns(bb.storage.kv, {
                limit: options.limit,
              });
              const stdout = options.json
                ? `${JSON.stringify({ runs }, null, 2)}\n`
                : `${formatRunsText(runs)}\n`;
              return { exitCode: 0, stdout };
            },
          }),
        },
      }),
    );
  };
}

export default async function plugin(bb: BbPluginApi): Promise<void> {
  await createPlugin()(bb);
}
