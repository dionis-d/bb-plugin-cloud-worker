Run heavy checks and isolated implementation work in Anthropic's Claude Cloud from any BB thread while keeping local settings, safety rules, and run history in one place.

## What you get

- **Configurable task tiers.** Set default Claude models and reasoning effort for `standard` and `heavy` tiers, plus the relay child model, polling interval, timeout, and extra coordinator rules in **Settings -> Installed plugins -> Cloud Worker** or with `bb plugin config`.
- **Direct launch and relay spawning.** Run `bb cloud-worker start` from Claude Code threads to open a cloud session directly in a temporary BB terminal, or run `bb cloud-worker spawn` from any provider (including Antigravity and Qwen) to launch a visible Claude Code relay child that polls `mcp__claude-code-remote__list_events` and returns the final answer.
- **Built-in safety rules.** Every task automatically prepends coordinator rules that restrict pushing to the named feature branch (or enforce read-only mode), forbid pushes to `main` or `master`, forbid pull request and release actions, and stop instead of answering folder trust prompts.
- **Run history.** Every started cloud session is stored under its own key in plugin storage and listed newest first with `bb cloud-worker list`.

## For agents

The bundled `cloud-worker` skill documents when to offload work to the cloud, how to choose `--tier standard` versus `--tier heavy`, how to use `bb cloud-worker spawn` and `bb cloud-worker start`, and how to verify pushed branches locally before opening a pull request.
