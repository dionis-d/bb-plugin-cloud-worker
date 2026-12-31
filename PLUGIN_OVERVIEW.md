Run heavy checks and isolated implementation work in Anthropic's Claude Cloud or OpenAI's Codex Cloud from any BB thread while keeping local settings, safety rules, and run history in one place.

## What you get

- **Dual cloud backends.** Choose `--backend claude` or `--backend codex` (or set `defaultBackend` in Settings). Codex Cloud runs on ChatGPT Codex quota even when Claude is rate-limited, starts from `origin`'s default branch, and returns the final answer directly when the turn completes.
- **Configurable task tiers and relays.** Set default models and reasoning effort for `standard` and `heavy` tiers on both Claude Cloud and Codex Cloud, an optional Codex Cloud environment ID (`codexEnvId`), relay child settings (`relayModel`/`relayEffort` for Claude and `codexRelayProvider`/`codexRelayModel`/`codexRelayEffort` for Codex), polling interval, timeout, and extra coordinator rules in **Settings -> Installed plugins -> Cloud Worker** or with `bb plugin config`.
- **Direct launch, relay spawning, and Codex follow-ups.** Run `bb cloud-worker start` directly, `bb cloud-worker spawn` to track a run in a visible relay child thread, and `bb cloud-worker resume` to send follow-up instructions to an existing Codex Cloud session.
- **Built-in safety rules.** Every task automatically prepends coordinator rules that restrict pushing to the named feature branch (or enforce read-only mode), instruct Codex Cloud workers to fetch `origin` and check out the pushed base commit, forbid pushes to `main` or `master`, forbid pull request and release actions, and stop instead of answering interactive prompts.
- **Run history.** Every started cloud session is stored under its own key in plugin storage and listed newest first with `bb cloud-worker list` (filterable with `--backend`).

## For agents

The bundled `cloud-worker` skill documents when to offload work to Claude Cloud or Codex Cloud, how to choose `--tier standard` versus `--tier heavy`, how to pass `--backend` and `--env`, how to use `spawn`, `start`, and `resume`, and how to verify pushed branches locally before opening a pull request.
