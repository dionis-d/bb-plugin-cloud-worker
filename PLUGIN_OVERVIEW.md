Run heavy checks and isolated implementation work in Anthropic's Claude Cloud or OpenAI's Codex Cloud from any BB thread — either through the native `codex-cloud` BB provider or through `bb cloud-worker` commands — while keeping settings, safety rules, and run history in one place.

## What you get

- **Native `codex-cloud` BB provider.** Select **Codex Cloud** in the BB provider picker or spawn directly with `bb thread spawn --provider codex-cloud`. Turn 1 executes `codex exec --cloud --json` and subsequent replies in the UI or via `bb thread tell` automatically resume the same Codex Cloud session with `codex exec resume --cloud --json`.
- **Dual cloud backends and task tiers.** Choose `--backend claude` or `--backend codex` (or set `defaultBackend` in Settings). Configure `standard` and `heavy` model/effort defaults for both Claude Cloud and Codex Cloud, an optional Codex Cloud environment ID (`codexEnvId`), Claude relay settings (`relayModel`, `relayEffort`), stepped Claude polling (`pollIntervalSeconds`, `60s` -> `90s` -> `120s` at the default `90s`), timeout, and extra coordinator rules in **Settings -> Installed plugins -> Cloud Worker** or with `bb plugin config`.
- **Safety-wrapped spawning with concurrency guardrails.** `bb cloud-worker spawn` checks BB concurrency limits before spawning (returning `concurrency_limit_reached` instead of silently queuing when full). On `--backend codex` it spawns a native `codex-cloud` child thread directly with branch/read-only safety rules; on `--backend claude` it spawns a visible `claude-code` relay child with stepped event polling.
- **Scriptable CLI launch and follow-ups.** `bb cloud-worker start` and `bb cloud-worker resume` remain available for direct CLI runs and one-off Codex `--env` overrides, with every started run stored in plugin KV and listed via `bb cloud-worker list`.

## For agents

The bundled `cloud-worker` skill documents the native `codex-cloud` provider, when to offload work to Claude Cloud or Codex Cloud, how to choose `--tier standard` versus `--tier heavy`, how `spawn`, `start`, and `resume` work, and how to verify pushed branches locally before opening a pull request.
