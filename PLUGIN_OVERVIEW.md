Heavy test suites, full builds, and multi-file refactors can lock up a laptop. Cloud Worker sends that work to fresh Linux containers in Anthropic's Claude Cloud or OpenAI's Codex Cloud while you keep working locally.

## What you get

- **Codex Cloud in the BB provider picker.** Start a remote `codex-cloud` thread directly from BB or via `bb thread spawn --provider codex-cloud`. Follow-up messages resume the same cloud session automatically, and rate-limit or sign-in errors trigger BB's retry and login flows.
- **Claude Cloud and Codex Cloud from any thread.** Use `bb cloud-worker spawn` or `start` to delegate work from any agent thread, switch between Claude and Codex quotas, and override `--model`, `--effort`, or `--env` per run.
- **Built-in guardrails.** Verifies that `HEAD` is pushed before launching, prepends branch or read-only rules so workers never push to `main` or `master`, and checks BB concurrency limits before spawning.
- **Focused defaults and visibility.** Configure 8 defaults in BB Settings, verify local CLI readiness with `bb cloud-worker status`, and inspect CLI runs alongside native `codex-cloud` threads with `bb cloud-worker list`.

## How it works

1. Push your current commit to GitHub so the cloud container can clone it.
2. Open a `codex-cloud` thread in BB, or run `bb cloud-worker spawn` with a task file and `--branch` or `--read-only`.
3. Follow results in your thread timeline, send follow-ups if needed, and review the pushed branch locally before opening a pull request.

## Requirements

- **Claude Cloud (optional).** Anthropic account with Claude Cloud access and the local `claude` CLI signed in.
- **Codex Cloud (optional).** OpenAI ChatGPT/Codex account with Codex Cloud access and the local `codex` CLI signed in via `codex login`.
- **GitHub remote.** Cloud containers clone from your GitHub remote rather than uploading local files.
