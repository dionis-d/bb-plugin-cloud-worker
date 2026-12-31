import { spawn } from "node:child_process";
import { existsSync as fsExistsSync } from "node:fs";
import path from "node:path";

export interface CodexExecInput {
  args: readonly string[];
  stdinText: string;
  cwd: string;
  signal?: AbortSignal;
  timeoutMs: number;
}

export interface CodexExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type CodexRunner = (input: CodexExecInput) => Promise<CodexExecResult>;

export interface ResolvedCodexCommand {
  command: string;
  prefixArgs: string[];
}

export function resolveCodexCommand(options?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  existsSync?: (targetPath: string) => boolean;
  execPath?: string;
}): ResolvedCodexCommand {
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") {
    return { command: "codex", prefixArgs: [] };
  }

  const env = options?.env ?? process.env;
  const exists = options?.existsSync ?? fsExistsSync;
  const execPath = options?.execPath ?? process.execPath;

  const rawPath =
    Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ??
    "";
  const dirs = rawPath
    .split(";")
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter((entry) => entry.length > 0);

  for (const dir of dirs) {
    const exePath = path.win32.join(dir, "codex.exe");
    if (exists(exePath)) {
      return { command: exePath, prefixArgs: [] };
    }
  }

  for (const dir of dirs) {
    const cmdPath = path.win32.join(dir, "codex.cmd");
    if (exists(cmdPath)) {
      const codexJsPath = path.win32.join(
        dir,
        "node_modules",
        "@openai",
        "codex",
        "bin",
        "codex.js",
      );
      if (exists(codexJsPath)) {
        return { command: execPath, prefixArgs: [codexJsPath] };
      }
    }
  }

  return { command: "codex", prefixArgs: [] };
}

function createNamedError(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

export function createCodexRunner(
  resolveCommand: () => ResolvedCodexCommand = () => resolveCodexCommand(),
): CodexRunner {
  return function runCodex(input: CodexExecInput): Promise<CodexExecResult> {
    if (input.signal?.aborted) {
      return Promise.reject(
        createNamedError("AbortError", "Codex execution aborted"),
      );
    }

    const { command, prefixArgs } = resolveCommand();

    return new Promise((resolve, reject) => {
      const child = spawn(command, [...prefixArgs, ...input.args], {
        cwd: input.cwd,
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        input.signal?.removeEventListener("abort", onAbort);
      };

      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      const finishResolve = (result: CodexExecResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const onAbort = () => {
        child.kill();
        finishReject(createNamedError("AbortError", "Codex execution aborted"));
      };

      if (input.signal) {
        input.signal.addEventListener("abort", onAbort, { once: true });
      }

      if (Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
        timer = setTimeout(() => {
          child.kill();
          finishReject(
            createNamedError(
              "TimeoutError",
              `Codex execution timed out after ${Math.max(1, Math.round(input.timeoutMs / 1000))}s`,
            ),
          );
        }, input.timeoutMs);
      }

      child.stdout.on("data", (chunk: Buffer | string) => {
        stdoutChunks.push(
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"),
        );
      });

      child.stderr.on("data", (chunk: Buffer | string) => {
        stderrChunks.push(
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"),
        );
      });

      child.stdin.on("error", () => {});
      child.stdin.end(input.stdinText, "utf8");

      child.on("error", (error) => {
        finishReject(error);
      });

      child.on("close", (code) => {
        finishResolve({
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          exitCode: code ?? 1,
        });
      });
    });
  };
}

export const defaultCodexRunner: CodexRunner = createCodexRunner();
