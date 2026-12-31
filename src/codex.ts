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

export interface CodexStreamInput {
  args: readonly string[];
  stdinText: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  onStdoutLine: (line: string) => void;
}

export interface CodexStreamExit {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  spawnError?: Error;
}

export interface CodexStreamHandle {
  done: Promise<CodexStreamExit>;
  kill: () => void;
}

export type CodexStreamSpawner = (input: CodexStreamInput) => CodexStreamHandle;

export interface ResolvedCodexCommand {
  command: string;
  prefixArgs: string[];
}

const MAX_STREAM_STDERR_CHARS = 32_768;

function resolveWindowsNodeCommand(
  codexDir: string,
  pathDirs: readonly string[],
  exists: (targetPath: string) => boolean,
  execPath: string,
): string {
  const siblingNode = path.win32.join(codexDir, "node.exe");
  if (exists(siblingNode)) {
    return siblingNode;
  }
  for (const dir of pathDirs) {
    const candidate = path.win32.join(dir, "node.exe");
    if (exists(candidate)) {
      return candidate;
    }
  }
  if (path.win32.basename(execPath).toLowerCase() === "node.exe") {
    return execPath;
  }
  return "node";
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
        return {
          command: resolveWindowsNodeCommand(dir, dirs, exists, execPath),
          prefixArgs: [codexJsPath],
        };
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

export function createCodexStreamSpawner(
  resolveCommand: (options?: {
    env?: NodeJS.ProcessEnv;
  }) => ResolvedCodexCommand = (options) => resolveCodexCommand(options),
): CodexStreamSpawner {
  return function spawnCodexStream(input: CodexStreamInput): CodexStreamHandle {
    const { command, prefixArgs } = resolveCommand({ env: input.env });
    const child = spawn(command, [...prefixArgs, ...input.args], {
      cwd: input.cwd,
      env: input.env,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutBuffer = "";
    let stderrTail = "";
    let settled = false;

    const emitCompleteLines = () => {
      let newlineIdx = stdoutBuffer.indexOf("\n");
      while (newlineIdx !== -1) {
        let line = stdoutBuffer.slice(0, newlineIdx);
        if (line.endsWith("\r")) {
          line = line.slice(0, -1);
        }
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
        input.onStdoutLine(line);
        newlineIdx = stdoutBuffer.indexOf("\n");
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      emitCompleteLines();
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrTail += chunk;
      if (stderrTail.length > MAX_STREAM_STDERR_CHARS) {
        stderrTail = stderrTail.slice(-MAX_STREAM_STDERR_CHARS);
      }
    });

    child.stdin.on("error", () => {});
    child.stdin.end(input.stdinText, "utf8");

    const done = new Promise<CodexStreamExit>((resolve) => {
      const finish = (exit: CodexStreamExit) => {
        if (settled) return;
        settled = true;
        resolve(exit);
      };

      child.on("error", (error) => {
        finish({
          exitCode: null,
          signal: null,
          stderr: stderrTail,
          spawnError: error,
        });
      });

      child.on("close", (code, signal) => {
        if (stdoutBuffer.length > 0) {
          const trailing = stdoutBuffer.endsWith("\r")
            ? stdoutBuffer.slice(0, -1)
            : stdoutBuffer;
          stdoutBuffer = "";
          input.onStdoutLine(trailing);
        }
        finish({
          exitCode: code,
          signal,
          stderr: stderrTail,
        });
      });
    });

    return {
      done,
      kill: () => {
        if (settled) return;
        try {
          child.kill();
        } catch {}
      },
    };
  };
}

export const defaultCodexStreamSpawner: CodexStreamSpawner =
  createCodexStreamSpawner();
