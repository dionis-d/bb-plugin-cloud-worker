# bb-plugin-cloud-worker

BB plugin that provides a native `codex-cloud` agent provider (`codex exec --cloud --json` / `codex exec resume --cloud --json`) alongside CLI commands to configure and run Claude Cloud (`claude --cloud`) and Codex Cloud worker sessions, spawn child threads, and list recorded runs.

## Native `codex-cloud` Provider

Cloud Worker registers `codex-cloud` ("Codex Cloud") as a first-class BB provider backed by `host.ts`:

- **BB UI & CLI:** Pick **Codex Cloud** in the new-thread provider picker or spawn directly with `bb thread spawn --parent-self --provider codex-cloud --model gpt-6.2-sol --reasoning-level medium --prompt "..."`.
- **Native multi-turn follow-ups:** Turn 1 runs `codex exec --cloud --json` and updates the thread identity to the returned Codex session UUID; replies in the UI or via `bb thread tell <threadId>` automatically run `codex exec resume --cloud --json <sessionId>`.
- **Curated models:** `gpt-6.2-sol` (default, `medium`), `gpt-6.3-astra` (`high`), `gpt-6.2-astra` (`high`), `gpt-6.1-sol` (`medium`), and `gpt-6-luna` (`low`), each supporting `low`, `medium`, `high`, `xhigh`, and `max` reasoning effort.
- **Health check:** Reports `ready`, `unauthenticated`, or `not_installed` using local `codex --version` and `codex login status` probes.

## Commands

Run `bb cloud-worker <command> --help` for full option details.

- `bb cloud-worker config [--json]` prints the active settings from BB Settings.
- `bb cloud-worker spawn --task-file <path> --name <name> (--branch <branch> | --read-only) [--backend claude|codex] [--env <envId>] [--tier standard|heavy] [--model <model>] [--effort <level>] [--cwd <path>] [--parent-thread <id>] [--timeout <minutes>] [--dry-run] [--json]`
  - Performs a pre-flight concurrency limit check against `concurrency-limit` before spawning (skipped on `--dry-run`) and fails fast with `concurrency_limit_reached` instead of queuing a pending thread when the global or target host limit is full.
  - On `--backend codex`, verifies that `HEAD` is pushed, wraps the task with Codex branch/read-only safety rules, and spawns a native `codex-cloud` child thread directly.
  - On `--backend claude`, spawns a visible `claude-code` relay child thread that runs `bb cloud-worker start --backend claude` and polls `mcp__claude-code-remote__list_events` on a stepped schedule (`60s` -> `90s` -> `120s` at the default `pollIntervalSeconds: 90`).
- `bb cloud-worker start --task-file <path> --name <name> (--branch <branch> | --read-only) [--backend claude|codex] [--env <envId>] [--tier standard|heavy] [--model <model>] [--effort <level>] [--cwd <path>] [--dry-run] [--json]` verifies that `HEAD` is pushed to the remote, prepends mandatory safety rules and configured extra rules, runs the selected cloud backend, and records the run. Remains available for scriptable CLI runs and one-off Codex `--env` overrides.
- `bb cloud-worker resume --session <id> (--message <text> | --message-file <path>) [--backend codex|claude] [--model <model>] [--effort <level>] [--cwd <path>] [--dry-run] [--json]` sends a follow-up turn to an existing CLI Codex Cloud session (or prints the direct `claude -p ... --cloud` hint when `--backend claude` is passed).
- `bb cloud-worker list [--backend claude|codex] [--limit 1..100] [--json]` lists recorded cloud runs newest first.

## Settings

Configure defaults in **Settings -> Installed plugins -> Cloud Worker** or through `bb plugin config cloud-worker`.

- `defaultBackend` (default `claude`, options `claude` or `codex`)
- `standardModel` (default `sonnet`) and `standardEffort` (default `medium`)
- `heavyModel` (default `opus`) and `heavyEffort` (default `high`)
- `relayModel` (default `claude-haiku-5-5`) and `relayEffort` (default `medium`)
- `codexStandardModel` (default `gpt-6.2-sol`) and `codexStandardEffort` (default `medium`)
- `codexHeavyModel` (default `gpt-6.3-astra`) and `codexHeavyEffort` (default `high`)
- `codexEnvId` (default empty, optional Codex Cloud `--env` ID)
- `pollIntervalSeconds` (default `90`, range `15` to `600`; stepped schedule `[round(2/3), 1x, round(4/3)]` clamped to `[15, 600]`)
- `timeoutMinutes` (default `60`, range `1` to `360`)
- `extraRules` (multiline text, max `4096` characters)

Settings changes take effect on the next CLI invocation or provider turn without reloading the plugin.

## Development

```bash
npm run typecheck
npm test
bb plugin build
bb plugin doctor
```
