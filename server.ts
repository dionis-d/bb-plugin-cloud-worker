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
  CLOUD_BACKENDS,
  DEFAULT_CLOUD_WORKER_SETTINGS,
  EFFORT_LEVELS,
  TASK_TIERS,
  buildCloudCommand,
  buildCodexExecArgs,
  buildCodexResumeArgs,
  buildRelayPrompt,
  buildTaskDocument,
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
  type CloudBackend,
  type CloudRun,
  type CloudWorkerSettings,
  type EffortLevel,
  type ParsedCodexOutput,
  type TaskMode,
  type TaskTier,
} from "./src/cloud.ts";
import {
  defaultCodexRunner,
  defaultProbeCliStatus,
  type CloudCliStatus,
  type CodexExecInput,
  type CodexRunner,
} from "./src/codex.ts";
import { buildCodexCloudFallbackModels } from "./src/codex-models.ts";
import { createGitInspector, type GitInspector } from "./src/git.ts";
import { listRuns, saveRun } from "./src/runs.ts";

export interface CloudWorkerPluginDeps {
  git?: GitInspector;
  codex?: CodexRunner;
  probeCliStatus?: (signal?: AbortSignal) => Promise<CloudCliStatus>;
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

const backendSettingSchema = z.string().superRefine((value, ctx) => {
  try {
    validateBackend(value);
  } catch (error) {
    ctx.addIssue({
      code: "custom",
      message: error instanceof Error ? error.message : "Invalid backend",
    });
  }
});

const concurrencyConfigSchema = z.object({
  globalLimit: z.number().nullable(),
  hosts: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      effectiveLimit: z.number(),
    }),
  ),
});

const envIdSettingSchema = z.string().superRefine((value, ctx) => {
  try {
    validateEnvId(value);
  } catch (error) {
    ctx.addIssue({
      code: "custom",
      message: error instanceof Error ? error.message : "Invalid env id",
    });
  }
});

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

const BACKEND_OPTION_LABELS: Record<CloudBackend, string> = {
  claude: "Claude Cloud",
  codex: "Codex Cloud",
};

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

async function readHostTextFile(
  bb: BbPluginApi,
  hostId: string,
  filePath: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  const file = await bb.sdk.files.read({
    hostId,
    path: filePath,
    signal,
  });
  return file.contentEncoding === "base64"
    ? Buffer.from(file.content, "base64").toString("utf8")
    : file.content;
}

async function runCodexAndParse(
  codexRunner: CodexRunner,
  input: CodexExecInput,
): Promise<{ parsed: ParsedCodexOutput; stdout: string; stderr: string }> {
  let execResult;
  try {
    execResult = await codexRunner(input);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new PluginCliError("codex cloud run cancelled", {
        code: "aborted",
      });
    }
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new PluginCliError(error.message, { code: "timeout" });
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new PluginCliError(`failed to execute codex CLI: ${message}`, {
      code: "codex_failed",
    });
  }

  const parsed = parseCodexJsonlOutput(execResult.stdout);
  if (execResult.exitCode !== 0 || parsed.error) {
    const detail = [
      parsed.error,
      execResult.stderr.trim().slice(-ERROR_OUTPUT_TAIL_CHARS),
      !parsed.error && !execResult.stderr.trim()
        ? execResult.stdout.trim().slice(-ERROR_OUTPUT_TAIL_CHARS)
        : "",
    ]
      .filter((part): part is string => Boolean(part && part.length > 0))
      .join("\n");
    throw new PluginCliError(
      `codex cloud execution failed (exit ${execResult.exitCode})${detail ? `:\n${detail}` : ""}`,
      { code: "codex_failed" },
    );
  }

  return { parsed, stdout: execResult.stdout, stderr: execResult.stderr };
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

async function assertWithinConcurrencyLimit(
  bb: BbPluginApi,
  targetHostId: string | null,
  signal: AbortSignal | undefined,
): Promise<void> {
  let verdict: ReturnType<typeof evaluateConcurrencyLimit>;
  try {
    const [running, config] = await Promise.all([
      bb.sdk.threads.listRunning({ signal }),
      bb.sdk.plugins.callRpc({
        pluginId: "concurrency-limit",
        method: "getConfiguration",
        outputSchema: concurrencyConfigSchema,
        signal,
      }),
    ]);
    verdict = evaluateConcurrencyLimit({
      running,
      targetHostId,
      config,
    });
  } catch {
    return;
  }

  if (verdict.blocked) {
    throw new PluginCliError(verdict.message, {
      code: "concurrency_limit_reached",
      hint: verdict.hint,
    });
  }
}

interface ConcurrencySummary {
  running: number;
  globalLimit: number | null;
  hostId: string | null;
  hostName: string | null;
  runningOnHost: number | null;
  effectiveLimit: number | null;
  availableSlots: number | null;
}

interface CloudWorkerStatusPayload {
  settings: {
    defaultBackend: CloudBackend;
    codexEnvId: string;
    claudeStandard: { model: string; effort: EffortLevel };
    claudeHeavy: { model: string; effort: EffortLevel };
    codexStandard: { model: string; effort: EffortLevel };
    codexHeavy: { model: string; effort: EffortLevel };
  };
  codexCloudProvider: {
    id: "codex-cloud";
    visibility: "installed";
  };
  cli: CloudCliStatus;
  concurrency: ConcurrencySummary | null;
}

type ListedCloudRun =
  | (CloudRun & { source: "cli" })
  | {
      source: "provider";
      backend: "codex";
      sessionId: string;
      threadId: string;
      status: string;
      url: null;
      envId: null;
      name: string;
      repoPath: string;
      commit: null;
      branch: string | null;
      tier: null;
      model: null;
      effort: null;
      parentThreadId: string | null;
      relayThreadId: null;
      startedAt: string;
    };

async function readConcurrencySummary(
  bb: BbPluginApi,
  targetHostId: string | null,
  signal: AbortSignal | undefined,
): Promise<ConcurrencySummary | null> {
  try {
    const [runningThreads, config] = await Promise.all([
      bb.sdk.threads.listRunning({ signal }),
      bb.sdk.plugins.callRpc({
        pluginId: "concurrency-limit",
        method: "getConfiguration",
        outputSchema: concurrencyConfigSchema,
        signal,
      }),
    ]);

    const running = runningThreads.length;
    const host =
      targetHostId !== null
        ? config.hosts.find((entry) => entry.id === targetHostId)
        : undefined;
    const hostId = host?.id ?? targetHostId;
    const hostName = host?.name ?? null;
    const runningOnHost =
      hostId !== null
        ? runningThreads.filter((thread) => thread.hostId === hostId).length
        : null;
    const effectiveLimit = host?.effectiveLimit ?? null;

    const remainingCandidates: number[] = [];
    if (config.globalLimit !== null) {
      remainingCandidates.push(Math.max(0, config.globalLimit - running));
    }
    if (effectiveLimit !== null && runningOnHost !== null) {
      remainingCandidates.push(Math.max(0, effectiveLimit - runningOnHost));
    }
    const availableSlots =
      remainingCandidates.length > 0 ? Math.min(...remainingCandidates) : null;

    return {
      running,
      globalLimit: config.globalLimit,
      hostId,
      hostName,
      runningOnHost,
      effectiveLimit,
      availableSlots,
    };
  } catch {
    return null;
  }
}

function formatStatusText(status: CloudWorkerStatusPayload): string {
  const { settings, codexCloudProvider, cli, concurrency } = status;
  const claudeLine = cli.claude.installed
    ? `installed (${cli.claude.version ?? "unknown version"})`
    : `not installed${cli.claude.statusMessage ? ` (${cli.claude.statusMessage})` : ""}`;
  const codexParts = [
    cli.codex.status,
    cli.codex.version ? `v${cli.codex.version}` : null,
    cli.codex.planLabel ? cli.codex.planLabel : null,
    !cli.codex.authenticated && cli.codex.statusMessage
      ? cli.codex.statusMessage
      : null,
  ].filter((part): part is string => Boolean(part));

  let concurrencyLine = "unavailable";
  if (concurrency !== null) {
    const parts = [
      `running=${concurrency.running}/${concurrency.globalLimit ?? "unlimited"}`,
    ];
    if (concurrency.hostId !== null) {
      const hostLabel = concurrency.hostName ?? concurrency.hostId;
      parts.push(
        `host ${hostLabel}=${concurrency.runningOnHost ?? 0}/${concurrency.effectiveLimit ?? "unlimited"}`,
      );
    }
    if (concurrency.availableSlots !== null) {
      parts.push(`available=${concurrency.availableSlots}`);
    }
    concurrencyLine = parts.join(", ");
  }

  return [
    `Default backend: ${settings.defaultBackend}`,
    `Claude defaults: standard=${settings.claudeStandard.model}/${settings.claudeStandard.effort}, heavy=${settings.claudeHeavy.model}/${settings.claudeHeavy.effort}`,
    `Codex defaults: standard=${settings.codexStandard.model}/${settings.codexStandard.effort}, heavy=${settings.codexHeavy.model}/${settings.codexHeavy.effort}, env=${settings.codexEnvId || "(none)"}`,
    `Provider: ${codexCloudProvider.id} (visibility: ${codexCloudProvider.visibility})`,
    `Claude CLI: ${claudeLine}`,
    `Codex CLI: ${codexParts.join(" ")}`,
    `Concurrency: ${concurrencyLine}`,
  ].join("\n");
}

function formatConfigText(config: CloudWorkerSettings): string {
  return [
    `defaultBackend: ${config.defaultBackend}`,
    `standardModel: ${config.standardModel}`,
    `standardEffort: ${config.standardEffort}`,
    `heavyModel: ${config.heavyModel}`,
    `heavyEffort: ${config.heavyEffort}`,
    `relayModel: ${config.relayModel}`,
    `relayEffort: ${config.relayEffort}`,
    `codexStandardModel: ${config.codexStandardModel}`,
    `codexStandardEffort: ${config.codexStandardEffort}`,
    `codexHeavyModel: ${config.codexHeavyModel}`,
    `codexHeavyEffort: ${config.codexHeavyEffort}`,
    `codexEnvId: ${config.codexEnvId || "(none)"}`,
    `pollIntervalSeconds: ${config.pollIntervalSeconds}`,
    `timeoutMinutes: ${config.timeoutMinutes}`,
    `extraRules: ${config.extraRules ? JSON.stringify(config.extraRules) : "(none)"}`,
  ].join("\n");
}

function formatRunsText(runs: ListedCloudRun[]): string {
  if (runs.length === 0) {
    return "No cloud worker runs recorded.";
  }
  return runs
    .map((run) => {
      if (run.source === "provider") {
        const branchSuffix = run.branch ? `  ${run.branch}` : "";
        return `${run.startedAt}  codex-cloud  ${run.threadId}  [${run.status}]  ${run.name}${branchSuffix}`;
      }
      const target = run.branch ?? "read-only";
      const extras = [run.envId ? `env=${run.envId}` : null, run.url].filter(
        (part): part is string => Boolean(part),
      );
      const suffix = extras.length > 0 ? `  ${extras.join("  ")}` : "";
      return `${run.startedAt}  ${run.backend}  ${run.sessionId}  ${run.name}  ${run.tier}/${run.model}/${run.effort}  ${target}${suffix}`;
    })
    .join("\n");
}

export function createPlugin(deps: CloudWorkerPluginDeps = {}) {
  const inspectGit = deps.git ?? createGitInspector();
  const codexRunner = deps.codex ?? defaultCodexRunner;
  const probeCliStatus = deps.probeCliStatus ?? defaultProbeCliStatus;
  const sleep = deps.sleep ?? defaultSleep;
  const platform = deps.platform ?? process.platform;
  const getTempDir = deps.tempDir ?? tmpdir;
  const now = deps.now ?? (() => new Date());
  const pollAttempts = deps.pollAttempts ?? DEFAULT_POLL_ATTEMPTS;
  const pollDelayMs = deps.pollDelayMs ?? DEFAULT_POLL_DELAY_MS;

  return async function plugin(bb: BbPluginApi): Promise<void> {
    const settings = bb.settings.define({
      defaultBackend: {
        type: "select",
        label: "Default cloud backend",
        description:
          "Cloud backend used when --backend is not specified (`claude` or `codex`).",
        options: [...CLOUD_BACKENDS],
        experimental_optionLabels: BACKEND_OPTION_LABELS,
        default: DEFAULT_CLOUD_WORKER_SETTINGS.defaultBackend,
        experimental_schema: backendSettingSchema,
      },
      standardModel: {
        type: "string",
        label: "Claude standard model",
        description:
          "Default Claude model for standard tasks (lint, tests, builds, straightforward fixes).",
        default: DEFAULT_CLOUD_WORKER_SETTINGS.standardModel,
        experimental_schema: modelSettingSchema,
      },
      standardEffort: {
        type: "select",
        label: "Claude standard effort",
        description: "Default reasoning effort for standard Claude tasks.",
        options: [...EFFORT_LEVELS],
        experimental_optionLabels: EFFORT_OPTION_LABELS,
        default: DEFAULT_CLOUD_WORKER_SETTINGS.standardEffort,
        experimental_schema: effortSettingSchema,
      },
      heavyModel: {
        type: "string",
        label: "Claude heavy model",
        description:
          "Default Claude model for heavy tasks (complex debugging, multi-file refactors, architecture).",
        default: DEFAULT_CLOUD_WORKER_SETTINGS.heavyModel,
        experimental_schema: modelSettingSchema,
      },
      heavyEffort: {
        type: "select",
        label: "Claude heavy effort",
        description: "Default reasoning effort for heavy Claude tasks.",
        options: [...EFFORT_LEVELS],
        experimental_optionLabels: EFFORT_OPTION_LABELS,
        default: DEFAULT_CLOUD_WORKER_SETTINGS.heavyEffort,
        experimental_schema: effortSettingSchema,
      },
      relayModel: {
        type: "string",
        label: "Claude relay child model",
        description:
          "Claude Code model for Claude Cloud relay child threads started by `bb cloud-worker spawn`.",
        default: DEFAULT_CLOUD_WORKER_SETTINGS.relayModel,
        experimental_schema: modelSettingSchema,
      },
      relayEffort: {
        type: "select",
        label: "Claude relay child effort",
        description: "Reasoning effort for Claude Cloud relay child threads.",
        options: [...EFFORT_LEVELS],
        experimental_optionLabels: EFFORT_OPTION_LABELS,
        default: DEFAULT_CLOUD_WORKER_SETTINGS.relayEffort,
        experimental_schema: effortSettingSchema,
      },
      codexStandardModel: {
        type: "string",
        label: "Codex standard model",
        description:
          "Default Codex Cloud model for standard tasks (lint, tests, builds, straightforward fixes).",
        default: DEFAULT_CLOUD_WORKER_SETTINGS.codexStandardModel,
        experimental_schema: modelSettingSchema,
      },
      codexStandardEffort: {
        type: "select",
        label: "Codex standard effort",
        description: "Default reasoning effort for standard Codex Cloud tasks.",
        options: [...EFFORT_LEVELS],
        experimental_optionLabels: EFFORT_OPTION_LABELS,
        default: DEFAULT_CLOUD_WORKER_SETTINGS.codexStandardEffort,
        experimental_schema: effortSettingSchema,
      },
      codexHeavyModel: {
        type: "string",
        label: "Codex heavy model",
        description:
          "Default Codex Cloud model for heavy tasks (complex debugging, multi-file refactors, architecture).",
        default: DEFAULT_CLOUD_WORKER_SETTINGS.codexHeavyModel,
        experimental_schema: modelSettingSchema,
      },
      codexHeavyEffort: {
        type: "select",
        label: "Codex heavy effort",
        description: "Default reasoning effort for heavy Codex Cloud tasks.",
        options: [...EFFORT_LEVELS],
        experimental_optionLabels: EFFORT_OPTION_LABELS,
        default: DEFAULT_CLOUD_WORKER_SETTINGS.codexHeavyEffort,
        experimental_schema: effortSettingSchema,
      },
      codexEnvId: {
        type: "string",
        label: "Codex Cloud environment ID",
        description:
          "Optional default Codex Cloud environment ID passed via --env (leave blank to let Codex choose).",
        default: DEFAULT_CLOUD_WORKER_SETTINGS.codexEnvId,
        experimental_schema: envIdSettingSchema,
      },
      pollIntervalSeconds: {
        type: "number",
        label: "Claude poll interval (seconds)",
        description:
          "Base interval in seconds for stepped Claude relay polling (15 to 600; default 90 polls at 60s, 90s, then 120s).",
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
        description:
          "Maximum minutes a relay child or Codex Cloud run waits before stopping (1 to 360).",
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
        defaultBackend: validateBackend(raw.defaultBackend),
        standardModel: raw.standardModel,
        standardEffort: validateEffort(raw.standardEffort),
        heavyModel: raw.heavyModel,
        heavyEffort: validateEffort(raw.heavyEffort),
        relayModel: raw.relayModel,
        relayEffort: validateEffort(raw.relayEffort),
        codexStandardModel: raw.codexStandardModel,
        codexStandardEffort: validateEffort(raw.codexStandardEffort),
        codexHeavyModel: raw.codexHeavyModel,
        codexHeavyEffort: validateEffort(raw.codexHeavyEffort),
        codexEnvId: validateEnvId(raw.codexEnvId),
        pollIntervalSeconds: raw.pollIntervalSeconds,
        timeoutMinutes: raw.timeoutMinutes,
        extraRules: raw.extraRules,
      };
    }

    function buildCodexCatalogOptions(
      current: Pick<
        CloudWorkerSettings,
        "codexStandardModel" | "codexStandardEffort" | "codexHeavyModel"
      >,
    ) {
      const extraModels =
        current.codexHeavyModel &&
        current.codexHeavyModel !== current.codexStandardModel
          ? [current.codexHeavyModel]
          : [];
      return {
        defaultModel: current.codexStandardModel,
        defaultEffort: current.codexStandardEffort,
        extraModels,
      };
    }

    function registerCodexCloudProvider(
      current: Pick<
        CloudWorkerSettings,
        "codexStandardModel" | "codexStandardEffort" | "codexHeavyModel"
      >,
    ) {
      const catalogOptions = buildCodexCatalogOptions(current);
      return bb.providers.register({
        id: "codex-cloud",
        displayName: "Codex Cloud",
        family: "codex",
        icon: "Cloud",
        strings: {
          signInHint: "Run `codex login` on this machine, then retry.",
          expiredHint:
            "Run `codex login` on this machine to refresh your sign-in.",
          installUrl: "https://github.com/openai/codex",
        },
        experimental_visibility: "installed",
        experimental_bridgeOptions: {
          defaultModel: catalogOptions.defaultModel,
          defaultEffort: catalogOptions.defaultEffort,
          extraModels: catalogOptions.extraModels,
        },
        maintenance: {
          health: true,
          usage: false,
          installation: false,
        },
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
          fallback: buildCodexCloudFallbackModels(catalogOptions),
        },
        deriveProviderOptions({ settings: currentSettings }) {
          return {
            codexEnvId:
              typeof currentSettings.codexEnvId === "string"
                ? currentSettings.codexEnvId
                : "",
            timeoutMinutes:
              typeof currentSettings.timeoutMinutes === "number"
                ? currentSettings.timeoutMinutes
                : DEFAULT_CLOUD_WORKER_SETTINGS.timeoutMinutes,
            extraRules:
              typeof currentSettings.extraRules === "string"
                ? currentSettings.extraRules
                : "",
          };
        },
      });
    }

    const initialSettings = await readSettings();
    let codexCloudRegistration = registerCodexCloudProvider(initialSettings);
    settings.onChange((next, prev) => {
      if (
        next.codexStandardModel === prev.codexStandardModel &&
        next.codexStandardEffort === prev.codexStandardEffort &&
        next.codexHeavyModel === prev.codexHeavyModel
      ) {
        return;
      }
      const nextEffort = (EFFORT_LEVELS as readonly string[]).includes(
        next.codexStandardEffort,
      )
        ? (next.codexStandardEffort as EffortLevel)
        : DEFAULT_CLOUD_WORKER_SETTINGS.codexStandardEffort;
      codexCloudRegistration.dispose();
      codexCloudRegistration = registerCodexCloudProvider({
        codexStandardModel: next.codexStandardModel,
        codexStandardEffort: nextEffort,
        codexHeavyModel: next.codexHeavyModel,
      });
    });

    bb.cli.register(
      defineCli({
        name: "cloud-worker",
        summary:
          "Configure and run Claude Cloud and Codex Cloud worker sessions and relay child threads",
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

          status: cliCommand({
            summary:
              "Check local Claude/Codex CLI readiness, codex-cloud provider, settings, and concurrency slots",
            options: {
              json: {
                type: "boolean",
                description: "Emit machine-readable JSON.",
              },
            },
            async run({ options }, ctx) {
              const currentSettings = await readSettings();

              let targetHostId: string | null = null;
              try {
                if (ctx.threadId) {
                  const thread = await bb.sdk.threads.get({
                    threadId: ctx.threadId,
                    signal: ctx.signal,
                  });
                  if (thread.environmentId) {
                    const env = await bb.sdk.environments.get({
                      environmentId: thread.environmentId,
                      signal: ctx.signal,
                    });
                    targetHostId = env.hostId;
                  }
                }
                if (targetHostId === null) {
                  const sysConfig = await bb.sdk.system.config({
                    signal: ctx.signal,
                  });
                  targetHostId = sysConfig.primaryHostId ?? null;
                }
              } catch {
                targetHostId = null;
              }

              const [cli, concurrency] = await Promise.all([
                probeCliStatus(ctx.signal),
                readConcurrencySummary(bb, targetHostId, ctx.signal),
              ]);

              const payload: CloudWorkerStatusPayload = {
                settings: {
                  defaultBackend: currentSettings.defaultBackend,
                  codexEnvId: currentSettings.codexEnvId,
                  claudeStandard: {
                    model: currentSettings.standardModel,
                    effort: currentSettings.standardEffort,
                  },
                  claudeHeavy: {
                    model: currentSettings.heavyModel,
                    effort: currentSettings.heavyEffort,
                  },
                  codexStandard: {
                    model: currentSettings.codexStandardModel,
                    effort: currentSettings.codexStandardEffort,
                  },
                  codexHeavy: {
                    model: currentSettings.codexHeavyModel,
                    effort: currentSettings.codexHeavyEffort,
                  },
                },
                codexCloudProvider: {
                  id: "codex-cloud",
                  visibility: "installed",
                },
                cli,
                concurrency,
              };

              const stdout = options.json
                ? `${JSON.stringify(payload, null, 2)}\n`
                : `${formatStatusText(payload)}\n`;
              return { exitCode: 0, stdout };
            },
          }),

          start: cliCommand({
            summary:
              "Start a Claude Cloud or Codex Cloud session directly",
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
              backend: {
                type: "enum",
                values: CLOUD_BACKENDS,
                description:
                  "Cloud backend (`claude` or `codex`, defaults to configured defaultBackend).",
              },
              env: {
                type: "string",
                description:
                  "Codex Cloud environment ID (supported only with --backend codex).",
              },
              tier: {
                type: "enum",
                values: TASK_TIERS,
                default: "standard",
                description: "Task tier selecting default model and effort.",
              },
              model: {
                type: "string",
                description: "Override the tier default model.",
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
                  "Preview resolved task and command without launching a session or saving a run.",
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
                  backend: options.backend as CloudBackend | undefined,
                  tier: options.tier as TaskTier,
                  model: options.model,
                  effort: options.effort as EffortLevel | undefined,
                  envId: options.env,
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

              const taskBody = await readHostTextFile(
                bb,
                hostId,
                resolvedTaskPath,
                ctx.signal,
              );

              const gitState = await inspectGit(targetCwd, ctx.signal);
              if (!gitState.pushedToRemote) {
                throw new PluginCliError(
                  `commit ${gitState.commit} is not on any remote branch`,
                  {
                    code: "unpushed_commit",
                    hint: "Push the current commit first: the cloud session clones from the remote repository.",
                  },
                );
              }

              const repoPath = normalizeRepoPath(gitState.repoRoot, platform);
              const pathApi = platform === "win32" ? path.win32 : path.posix;

              let taskDocument: string;
              try {
                taskDocument = buildTaskDocument({
                  mode,
                  taskBody,
                  extraRules: currentSettings.extraRules,
                  backend: resolved.backend,
                  commit: gitState.commit,
                });
              } catch (error) {
                throw toInvalidValueError(error);
              }

              if (resolved.backend === "codex") {
                const args = buildCodexExecArgs({
                  cwd: repoPath,
                  model: resolved.model,
                  effort: resolved.effort,
                  envId: resolved.envId,
                });

                if (options["dry-run"]) {
                  const payload = {
                    dryRun: true,
                    backend: "codex" as const,
                    cwd: repoPath,
                    commit: gitState.commit,
                    dirty: gitState.dirty,
                    tier: resolved.tier,
                    model: resolved.model,
                    effort: resolved.effort,
                    envId: resolved.envId,
                    branch: mode.kind === "branch" ? mode.branch : null,
                    args,
                    task: taskDocument,
                  };
                  const stdout = options.json
                    ? `${JSON.stringify(payload, null, 2)}\n`
                    : `Dry run (codex ${resolved.tier}: ${resolved.model} / ${resolved.effort})\nArgs: codex ${args.join(" ")}\n`;
                  return { exitCode: 0, stdout };
                }

                const { parsed, stdout: rawStdout, stderr: rawStderr } =
                  await runCodexAndParse(codexRunner, {
                    args,
                    stdinText: taskDocument,
                    cwd: repoPath,
                    signal: ctx.signal,
                    timeoutMs: currentSettings.timeoutMinutes * 60_000,
                  });

                if (!parsed.sessionId) {
                  const detail = (rawStderr.trim() || rawStdout.trim()).slice(
                    -ERROR_OUTPUT_TAIL_CHARS,
                  );
                  throw new PluginCliError(
                    `no Codex Cloud thread id was returned.${detail ? ` Output:\n${detail}` : ""}`,
                    { code: "session_not_created" },
                  );
                }

                const run: CloudRun = {
                  sessionId: parsed.sessionId,
                  backend: "codex",
                  url: null,
                  envId: resolved.envId,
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
                  finalMessage: parsed.finalMessage,
                  turnCompleted: parsed.turnCompleted,
                  uncommittedChangesNotSent: gitState.dirty,
                };
                const header = `Completed Codex Cloud run ${run.sessionId} (${run.tier}: ${run.model} / ${run.effort})`;
                const stdout = options.json
                  ? `${JSON.stringify(resultPayload, null, 2)}\n`
                  : parsed.finalMessage
                    ? `${header}\n\n${parsed.finalMessage}\n`
                    : `${header}\n`;
                return { exitCode: 0, stdout };
              }

              let tempTaskPath: string;
              let command: string;
              try {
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
                  backend: "claude" as const,
                  cwd: repoPath,
                  commit: gitState.commit,
                  dirty: gitState.dirty,
                  tier: resolved.tier,
                  model: resolved.model,
                  effort: resolved.effort,
                  envId: null,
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
                backend: "claude",
                url: parsedSession.url,
                envId: null,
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
              "Spawn a native Codex Cloud child thread or a visible Claude Cloud relay child thread",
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
              backend: {
                type: "enum",
                values: CLOUD_BACKENDS,
                description:
                  "Cloud backend (`claude` or `codex`, defaults to configured defaultBackend).",
              },
              env: {
                type: "string",
                description:
                  "Codex Cloud environment ID (must match configured codexEnvId for native spawn; use `start --backend codex --env` for one-off overrides).",
              },
              tier: {
                type: "enum",
                values: TASK_TIERS,
                default: "standard",
                description: "Task tier selecting default model and effort.",
              },
              model: {
                type: "string",
                description: "Override the tier default model.",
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
                  "Override Claude relay timeout in minutes (1 to 360).",
              },
              "dry-run": {
                type: "boolean",
                description:
                  "Preview the spawn payload without checking concurrency or spawning a child thread.",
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
              try {
                name = validateSessionName(options.name);
                resolved = resolveExecution(currentSettings, {
                  backend: options.backend as CloudBackend | undefined,
                  tier: options.tier as TaskTier,
                  model: options.model,
                  effort: options.effort as EffortLevel | undefined,
                  envId: options.env,
                });
              } catch (error) {
                throw toInvalidValueError(error);
              }

              if (
                resolved.backend === "codex" &&
                options.env !== undefined &&
                options.env !== currentSettings.codexEnvId
              ) {
                throw new PluginCliError(
                  `--env "${options.env}" does not match configured codexEnvId "${currentSettings.codexEnvId || "(none)"}"`,
                  {
                    code: "invalid_value",
                    hint: "Set codexEnvId in Cloud Worker settings or use `bb cloud-worker start --backend codex --env <id>` for a one-off environment override.",
                  },
                );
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

              const parentEnv = parentThread.environmentId
                ? await bb.sdk.environments.get({
                    environmentId: parentThread.environmentId,
                    signal: ctx.signal,
                  })
                : null;

              const repoDir = options.cwd ?? ctx.cwd ?? parentEnv?.path ?? undefined;
              if (!repoDir) {
                throw new PluginCliError("repository directory is required", {
                  code: "missing_required",
                  hint: "Pass --cwd <path> or run from inside a repository.",
                });
              }

              const environment = parentThread.environmentId
                ? ({
                    type: "reuse",
                    environmentId: parentThread.environmentId,
                  } as const)
                : ({ type: "project-default" } as const);

              const resolveTargetHostId = async (): Promise<string | null> => {
                if (parentEnv?.hostId) {
                  return parentEnv.hostId;
                }
                try {
                  const sysConfig = await bb.sdk.system.config({
                    signal: ctx.signal,
                  });
                  return sysConfig.primaryHostId ?? null;
                } catch {
                  return null;
                }
              };

              const resolvedTaskFile = resolvePathForPlatform(
                options["task-file"],
                ctx.cwd ?? repoDir,
                platform,
              );

              if (resolved.backend === "codex") {
                const gitState = await inspectGit(repoDir, ctx.signal);
                if (!gitState.pushedToRemote) {
                  throw new PluginCliError(
                    `commit ${gitState.commit} is not on any remote branch`,
                    {
                      code: "unpushed_commit",
                      hint: "Push the current commit first: the cloud session clones from the remote repository.",
                    },
                  );
                }

                const { hostId } = await resolveInvokingContext(
                  bb,
                  ctx.threadId,
                  ctx.signal,
                );
                const taskBody = await readHostTextFile(
                  bb,
                  hostId,
                  resolvedTaskFile,
                  ctx.signal,
                );

                let taskDocument: string;
                try {
                  taskDocument = buildTaskDocument({
                    mode,
                    taskBody,
                    extraRules: currentSettings.extraRules,
                    backend: "codex",
                    commit: gitState.commit,
                  });
                } catch (error) {
                  throw toInvalidValueError(error);
                }

                const repoPath = normalizeRepoPath(gitState.repoRoot, platform);
                const parentEnvPath = parentEnv?.path
                  ? normalizeRepoPath(parentEnv.path, platform)
                  : null;
                const sameAsParentEnv =
                  parentEnvPath !== null &&
                  (platform === "win32"
                    ? parentEnvPath.toLowerCase() === repoPath.toLowerCase()
                    : parentEnvPath === repoPath);
                const targetHostId = await resolveTargetHostId();
                const codexEnvironment =
                  options.cwd && !sameAsParentEnv && targetHostId
                    ? ({
                        type: "host",
                        hostId: targetHostId,
                        workspace: {
                          type: "unmanaged",
                          path: repoPath,
                        },
                      } as const)
                    : environment;

                const title = `Codex Cloud: ${name}`;
                const spawnArgs = {
                  projectId: parentThread.projectId,
                  environment: codexEnvironment,
                  providerId: "codex-cloud",
                  model: resolved.model,
                  reasoningLevel: resolved.effort,
                  permissionMode: "full" as const,
                  parentThreadId,
                  visibility: "visible" as const,
                  title,
                  prompt: taskDocument,
                };

                if (options["dry-run"]) {
                  const payload = {
                    dryRun: true,
                    backend: "codex" as const,
                    providerId: "codex-cloud" as const,
                    envId: resolved.envId,
                    tier: resolved.tier,
                    model: resolved.model,
                    effort: resolved.effort,
                    branch: mode.kind === "branch" ? mode.branch : null,
                    commit: gitState.commit,
                    spawn: spawnArgs,
                  };
                  const stdout = options.json
                    ? `${JSON.stringify(payload, null, 2)}\n`
                    : `Dry run Codex Cloud spawn: ${title} (${resolved.model} / ${resolved.effort})\n`;
                  return { exitCode: 0, stdout };
                }

                await assertWithinConcurrencyLimit(bb, targetHostId, ctx.signal);

                const spawned = await bb.sdk.threads.spawn(spawnArgs);

                const resultPayload = {
                  threadId: spawned.id,
                  relayThreadId: null,
                  providerId: "codex-cloud" as const,
                  parentThreadId,
                  title,
                  backend: "codex" as const,
                  envId: resolved.envId,
                  tier: resolved.tier,
                  model: resolved.model,
                  effort: resolved.effort,
                  branch: mode.kind === "branch" ? mode.branch : null,
                  commit: gitState.commit,
                };
                const stdout = options.json
                  ? `${JSON.stringify(resultPayload, null, 2)}\n`
                  : `Spawned Codex Cloud thread ${spawned.id} (${title})\n`;
                return { exitCode: 0, stdout };
              }

              let relayModel: string;
              let relayEffort: EffortLevel;
              try {
                relayModel = validateModel(currentSettings.relayModel);
                relayEffort = validateEffort(currentSettings.relayEffort);
              } catch (error) {
                throw toInvalidValueError(error);
              }

              const timeoutMinutes =
                options.timeout ?? currentSettings.timeoutMinutes;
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

              const title = `Cloud relay: ${name}`;
              const spawnArgs = {
                projectId: parentThread.projectId,
                environment,
                providerId: "claude-code",
                model: relayModel,
                reasoningLevel: relayEffort,
                permissionMode: "auto" as const,
                parentThreadId,
                visibility: "visible" as const,
                title,
                prompt,
              };

              if (options["dry-run"]) {
                const payload = {
                  dryRun: true,
                  backend: "claude" as const,
                  providerId: "claude-code" as const,
                  envId: null,
                  tier: resolved.tier,
                  model: resolved.model,
                  effort: resolved.effort,
                  relayModel,
                  relayEffort,
                  branch: mode.kind === "branch" ? mode.branch : null,
                  pollIntervalSeconds: currentSettings.pollIntervalSeconds,
                  timeoutMinutes,
                  spawn: spawnArgs,
                };
                const stdout = options.json
                  ? `${JSON.stringify(payload, null, 2)}\n`
                  : `Dry run relay spawn: ${title} (claude-code: ${relayModel} / ${relayEffort})\n`;
                return { exitCode: 0, stdout };
              }

              const targetHostId = await resolveTargetHostId();
              await assertWithinConcurrencyLimit(bb, targetHostId, ctx.signal);

              const relayThread = await bb.sdk.threads.spawn(spawnArgs);

              const resultPayload = {
                threadId: relayThread.id,
                relayThreadId: relayThread.id,
                providerId: "claude-code" as const,
                parentThreadId,
                title,
                backend: "claude" as const,
                envId: null,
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
                : `Spawned relay thread ${relayThread.id} (${title})\n`;
              return { exitCode: 0, stdout };
            },
          }),

          resume: cliCommand({
            summary: "Send a follow-up message to an existing cloud session",
            options: {
              session: {
                type: "string",
                required: true,
                description: "Existing cloud session or thread id.",
              },
              message: {
                type: "string",
                description: "Follow-up message text.",
              },
              "message-file": {
                type: "string",
                description:
                  "Path to a file containing the follow-up message on the invoking host.",
              },
              backend: {
                type: "enum",
                values: CLOUD_BACKENDS,
                default: "codex",
                description: "Cloud backend (`codex` or `claude`, default `codex`).",
              },
              model: {
                type: "string",
                description: "Optional model override for the follow-up turn.",
              },
              effort: {
                type: "enum",
                values: EFFORT_LEVELS,
                description: "Optional reasoning effort override.",
              },
              cwd: {
                type: "string",
                description:
                  "Working directory (defaults to the caller working directory).",
              },
              "dry-run": {
                type: "boolean",
                description:
                  "Preview the resume arguments without invoking Codex.",
              },
              json: {
                type: "boolean",
                description: "Emit machine-readable JSON.",
              },
            },
            constraints: [
              { kind: "exactly-one", options: ["message", "message-file"] },
            ],
            async run({ options }, ctx) {
              let sessionId: string;
              let backend: CloudBackend;
              try {
                sessionId = validateSessionId(options.session);
                backend = validateBackend(options.backend);
              } catch (error) {
                throw toInvalidValueError(error);
              }

              if (backend === "claude") {
                throw new PluginCliError(
                  "bb cloud-worker resume supports only the codex backend",
                  {
                    code: "unsupported_backend",
                    hint: `Run \`claude -p "<message>" --cloud ${sessionId} < /dev/null\` directly for Claude Cloud follow-ups.`,
                  },
                );
              }

              const currentSettings = await readSettings();
              const targetCwd = options.cwd ?? ctx.cwd;
              if (!targetCwd) {
                throw new PluginCliError("working directory is required", {
                  code: "missing_required",
                  hint: "Pass --cwd <path> or run from inside a repository.",
                });
              }

              let messageText: string;
              if (options.message !== undefined) {
                messageText = options.message;
              } else {
                const { hostId } = await resolveInvokingContext(
                  bb,
                  ctx.threadId,
                  ctx.signal,
                );
                const resolvedMessagePath = resolvePathForPlatform(
                  options["message-file"]!,
                  targetCwd,
                  platform,
                );
                messageText = await readHostTextFile(
                  bb,
                  hostId,
                  resolvedMessagePath,
                  ctx.signal,
                );
              }

              if (messageText.trim().length === 0) {
                throw new PluginCliError(
                  "follow-up message must not be empty",
                  { code: "invalid_value" },
                );
              }

              let args: string[];
              try {
                args = buildCodexResumeArgs({
                  sessionId,
                  model: options.model,
                  effort: options.effort as EffortLevel | undefined,
                });
              } catch (error) {
                throw toInvalidValueError(error);
              }

              const cwd = normalizeRepoPath(targetCwd, platform);
              if (options["dry-run"]) {
                const payload = {
                  dryRun: true,
                  sessionId,
                  backend: "codex" as const,
                  cwd,
                  args,
                  message: messageText,
                };
                const stdout = options.json
                  ? `${JSON.stringify(payload, null, 2)}\n`
                  : `Dry run resume (codex ${sessionId})\nArgs: codex ${args.join(" ")}\n`;
                return { exitCode: 0, stdout };
              }

              const { parsed } = await runCodexAndParse(codexRunner, {
                args,
                stdinText: messageText,
                cwd,
                signal: ctx.signal,
                timeoutMs: currentSettings.timeoutMinutes * 60_000,
              });

              const resultPayload = {
                sessionId: parsed.sessionId ?? sessionId,
                backend: "codex" as const,
                finalMessage: parsed.finalMessage,
                turnCompleted: parsed.turnCompleted,
              };
              const header = `Resumed Codex Cloud session ${resultPayload.sessionId}`;
              const stdout = options.json
                ? `${JSON.stringify(resultPayload, null, 2)}\n`
                : parsed.finalMessage
                  ? `${header}\n\n${parsed.finalMessage}\n`
                  : `${header}\n`;
              return { exitCode: 0, stdout };
            },
          }),

          list: cliCommand({
            summary:
              "List recorded CLI cloud worker runs and native codex-cloud threads newest first",
            options: {
              limit: {
                type: "integer",
                min: 1,
                max: 100,
                default: 20,
                description: "Maximum number of runs to return (1 to 100).",
              },
              backend: {
                type: "enum",
                values: CLOUD_BACKENDS,
                description: "Filter runs by backend (`claude` or `codex`).",
              },
              json: {
                type: "boolean",
                description: "Emit machine-readable JSON.",
              },
            },
            async run({ options }, ctx) {
              const backend = options.backend as CloudBackend | undefined;
              const cliRuns = await listRuns(bb.storage.kv, {
                limit: options.limit,
                backend,
              });
              const merged: ListedCloudRun[] = cliRuns.map((run) => ({
                ...run,
                source: "cli" as const,
              }));

              if (backend === undefined || backend === "codex") {
                try {
                  const PAGE_SIZE = 200;
                  const MAX_PAGES = 10;
                  for (let page = 0; page < MAX_PAGES; page += 1) {
                    const threads = await bb.sdk.threads.list({
                      limit: PAGE_SIZE,
                      offset: page * PAGE_SIZE,
                      archived: false,
                      signal: ctx.signal,
                    });
                    for (const thread of threads) {
                      if (
                        thread.providerId !== "codex-cloud" ||
                        thread.deletedAt !== null
                      ) {
                        continue;
                      }
                      merged.push({
                        source: "provider",
                        backend: "codex",
                        sessionId: thread.id,
                        threadId: thread.id,
                        status: thread.status,
                        url: null,
                        envId: null,
                        name: thread.title ?? thread.titleFallback ?? thread.id,
                        repoPath: thread.environmentPath ?? "",
                        commit: null,
                        branch: thread.environmentBranchName ?? null,
                        tier: null,
                        model: null,
                        effort: null,
                        parentThreadId: thread.parentThreadId,
                        relayThreadId: null,
                        startedAt: new Date(thread.createdAt).toISOString(),
                      });
                    }
                    if (threads.length < PAGE_SIZE) {
                      break;
                    }
                  }
                } catch (error) {
                  bb.log.warn(
                    `failed to list native codex-cloud threads: ${
                      error instanceof Error ? error.message : String(error)
                    }`,
                  );
                }
              }

              merged.sort((a, b) => {
                const timeDiff =
                  Date.parse(b.startedAt) - Date.parse(a.startedAt);
                if (!Number.isNaN(timeDiff) && timeDiff !== 0) {
                  return timeDiff;
                }
                if (a.startedAt !== b.startedAt) {
                  return b.startedAt.localeCompare(a.startedAt);
                }
                return b.sessionId.localeCompare(a.sessionId);
              });

              const runs = merged.slice(0, options.limit);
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
