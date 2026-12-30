import { execFile } from "node:child_process";

export interface GitRepoState {
  repoRoot: string;
  commit: string;
  pushedToRemote: boolean;
  dirty: boolean;
}

export interface GitCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type GitCommandRunner = (
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
) => Promise<GitCommandResult>;

export type GitInspector = (
  cwd: string,
  signal?: AbortSignal,
) => Promise<GitRepoState>;

export function defaultGitRunner(
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<GitCommandResult> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...args],
      { cwd, signal, encoding: "utf8", windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout, stderr, exitCode: 0 });
          return;
        }
        if (error.name === "AbortError") {
          reject(error);
          return;
        }
        const exitCode = typeof error.code === "number" ? error.code : 1;
        resolve({ stdout, stderr: stderr || error.message, exitCode });
      },
    );
  });
}

async function runRequiredGit(
  runner: GitCommandRunner,
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<string> {
  const result = await runner(args, cwd, signal);
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
    throw new Error(`git ${args.join(" ")} failed: ${detail}`);
  }
  return result.stdout.trim();
}

export function createGitInspector(
  runner: GitCommandRunner = defaultGitRunner,
): GitInspector {
  return async function inspectGitRepo(
    cwd: string,
    signal?: AbortSignal,
  ): Promise<GitRepoState> {
    const repoRoot = await runRequiredGit(
      runner,
      ["rev-parse", "--show-toplevel"],
      cwd,
      signal,
    );
    const commit = await runRequiredGit(
      runner,
      ["rev-parse", "HEAD"],
      repoRoot,
      signal,
    );
    const remoteBranches = await runRequiredGit(
      runner,
      ["branch", "-r", "--contains", commit],
      repoRoot,
      signal,
    );
    const status = await runRequiredGit(
      runner,
      ["status", "--porcelain"],
      repoRoot,
      signal,
    );

    return {
      repoRoot,
      commit,
      pushedToRemote: remoteBranches.length > 0,
      dirty: status.length > 0,
    };
  };
}
