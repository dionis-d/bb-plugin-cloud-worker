# Security and privacy

This is a full-trust BB plugin that registers the `codex-cloud` provider bridge (`host.ts`) and `bb cloud-worker` CLI commands (`server.ts`). Install it only from a source you trust.

## Execution model and trust boundary

- **Local binaries.** The plugin invokes `git`, `claude`, and `codex` on the agent host using the trusted host `PATH` (resolving `node.exe` beside `codex.cmd` or on `PATH` on Windows so `shell: false` is always used for Codex subprocesses). Do not place untrusted executables earlier on `PATH`.
- **No bundled credentials.** The plugin does not store, copy, or transmit your API keys or login tokens. Claude Cloud uses your existing local Claude CLI sign-in, and Codex Cloud uses your existing local Codex CLI sign-in.
- **External cloud processing.** Prompts, task files, and commits pushed to your Git remote are processed by Anthropic's Claude Cloud or OpenAI's Codex Cloud under those providers' terms and privacy policies. Only run cloud tasks against repositories you intend to share with the selected cloud backend.
- **Claude Cloud PTY launch.** Starting a Claude Cloud session writes the safety-wrapped task document to a randomly named file in the host temporary directory (`os.tmpdir()`), runs `claude --cloud` inside a BB terminal, and removes the temporary file and force-closes the terminal in a `finally` block. Never put secrets inside task files or `extraRules`. If Claude stops on a folder trust or confirmation prompt, the plugin aborts rather than answering it automatically.
- **Codex Cloud native provider.** The `codex-cloud` provider runs remote container sessions with `permissionMode: "full"` inside OpenAI's cloud sandbox and does not send BB's local workspace `instructions` block (preventing local host paths from leaking into remote prompts). Mandatory coordinator rules prepended by `bb cloud-worker start` and `spawn` are prompt-level instructions, not an operating-system sandbox.
- **Local state.** Plugin settings and CLI run metadata (session IDs, names, repository paths, commits, branches, model/effort tiers, and timestamps) are stored in BB's local plugin KV storage. Treat cloud transcripts and recorded metadata as private runtime data and redact them before sharing in public issues.
- **Untrusted remote output.** Cloud worker replies and transcripts come from remote model runs. Review any pushed branch diff and check for unexpected changes or secrets locally before opening or merging a pull request.

## Reporting a vulnerability

Do not post credentials, private repository URLs, or raw session logs in public issues. Report suspected security issues privately through GitHub's private vulnerability reporting on [dionis-d/bb-plugin-cloud-worker](https://github.com/dionis-d/bb-plugin-cloud-worker/security/advisories/new).

## Public contribution and release checks

Before committing, inspect `git diff --cached` and `git diff --cached --name-only` for credentials, personal emails, local user paths, private repository names, logs, and real session or thread IDs.

Use your GitHub `noreply` email for commit privacy and verify it with `git var GIT_AUTHOR_IDENT`. Never place secrets in issues, pull requests, workflow files, or tests.

Pull requests run `npm run typecheck`, `npm test`, `npm audit --audit-level=low`, `npm pack --dry-run --ignore-scripts`, and a redacted Gitleaks full-history scan on GitHub-hosted runners with read-only `contents: read` permissions and SHA-pinned GitHub Actions. Keep secret scanning, push protection, Dependabot security updates, and private vulnerability reporting enabled in repository settings.

Before publishing a release, run `bb plugin build`, `bb plugin doctor`, `bb plugin publish --check`, and `npm pack --dry-run --ignore-scripts`, and verify that source maps (`dist/*.map`), `.env` files, and private diagnostics are excluded.
