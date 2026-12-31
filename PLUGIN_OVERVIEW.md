Run heavy checks and isolated implementation work in Anthropic's Claude Cloud or OpenAI's Codex Cloud from any BB thread through the native `codex-cloud` BB provider or `bb cloud-worker` commands while keeping settings, safety rules, and run history in one place.

## What you get

- **Native `codex-cloud` BB provider.** Pick **Codex Cloud** in the BB provider picker on hosts where `codex` is installed, or spawn directly with `bb thread spawn --provider codex-cloud`. Turn 1 runs `codex exec --cloud --json` and follow-up messages in the UI or via `bb thread tell` resume the same remote session with `codex exec resume --cloud --json`. The default model and reasoning effort follow your `codexModel` and `codexEffort` settings (including custom slugs), and failures are classified (`rate-limit`, `unauthorized`, `overloaded`, `connection-failed`, `context-window-exceeded`) for BB retries and sign-in prompts.
- **Focused defaults for both cloud backends.** Choose `--backend claude` or `--backend codex` (or set `defaultBackend` in Settings). Configure default Claude and Codex models and reasoning efforts, an optional Codex Cloud environment ID (`codexEnvId`), timeout, and extra coordinator rules in **Settings > Installed plugins > Cloud Worker** or with `bb plugin config`, and override any single CLI run with `--model` and `--effort`.
- **Readiness checks and concurrency guardrails.** Run `bb cloud-worker status [--json]` to verify Claude CLI, Codex CLI (`--version` and `codex login status`), the `codex-cloud` provider, active settings, and host/global concurrency slots. `bb cloud-worker spawn` checks BB concurrency limits before spawning and fails fast with `concurrency_limit_reached` when full. On `--backend codex` it spawns a native `codex-cloud` child thread directly with branch or read-only safety rules; on `--backend claude` it spawns a visible `claude-code` relay child with stepped event polling (`60s`, `90s`, then `120s`).
- **Scriptable CLI launch, follow-ups, and unified listing.** `bb cloud-worker start` and `bb cloud-worker resume` support direct CLI runs and one-off Codex `--env` overrides, and `bb cloud-worker list` merges recorded CLI runs with native `codex-cloud` threads newest first.

## Requirements

- **Claude Cloud (optional).** Requires an Anthropic account with Claude Cloud access and the local `claude` CLI installed and signed in on your agent host.
- **Codex Cloud (optional).** Requires an OpenAI ChatGPT/Codex account with Codex Cloud access and the local `codex` CLI installed and signed in (`codex login`) on your agent host.
- **GitHub remote.** Cloud sessions clone from your repository's remote, so commits must be pushed before starting a cloud run.

## For agents

The bundled `cloud-worker` skill documents `bb cloud-worker status`, the native `codex-cloud` provider, when to offload work to Claude Cloud or Codex Cloud, how to override models and reasoning effort per run, how `spawn`, `start`, `resume`, and `list` work, and how to verify pushed branches locally before opening a pull request.
