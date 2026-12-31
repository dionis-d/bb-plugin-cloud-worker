# bb-plugin-cloud-worker

BB plugin that provides a native `codex-cloud` agent provider (`codex exec --cloud --json` / `codex exec resume --cloud --json`) alongside CLI commands to configure and run Claude Cloud (`claude --cloud`) and Codex Cloud worker sessions, spawn child threads, and list recorded runs.

## Native `codex-cloud` Provider

Cloud Worker registers `codex-cloud` ("Codex Cloud") as a first-class BB provider backed by `host.ts`:

- **BB UI & CLI:** Pick **Codex Cloud** in the new-thread provider picker (listed with `experimental_visibility: "installed"` on hosts where `codex` is installed) or spawn directly with `bb thread spawn --parent-self --provider codex-cloud --model gpt-6.2-sol --reasoning-level medium --prompt "..."`.
- **Native multi-turn follow-ups:** Turn 1 runs `codex exec --cloud --json` and updates the thread identity to the returned Codex session UUID; replies in the UI or via `bb thread tell <threadId>` automatically run `codex exec resume --cloud --json <sessionId>`.
- **Dynamic model catalog:** Built-in models include `gpt-6.2-sol`, `gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`, and `gpt-6-luna`, each supporting `low`, `medium`, `high`, `xhigh`, and `max` reasoning effort. Changing `codexStandardModel`, `codexStandardEffort`, or `codexHeavyModel` in Settings dynamically re-registers the provider catalog (marking the configured default model/effort and appending any custom slugs).
- **Error classification & health check:** Classifies Codex failures (`rate-limit`, `unauthorized`, `overloaded`, `connection-failed`, `context-window-exceeded`, `unknown`) with `category` and `errorInfo` on `provider.error` so BB's `provider-retry` plugin and UI handle retries and sign-in prompts properly. Health checks report `ready`, `unauthenticated`, or `not_installed` using local `codex --version` and `codex login status` probes.

## Commands

Run `bb cloud-worker <command> --help` for full option details.

- `bb cloud-worker config [--json]` prints the active settings from BB Settings.
- `bb cloud-worker status [--json]` runs a local readiness check across effective settings, the `codex-cloud` provider (`visibility: "installed"`), local Claude CLI and Codex CLI (`--version` / `codex login status`), and current host/global concurrency slots.
- `bb cloud-worker spawn --task-file <path> --name <name> (--branch <branch> | --read-only) [--backend claude|codex] [--env <envId>] [--tier standard|heavy] [--model <model>] [--effort <level>] [--cwd <path>] [--parent-thread <id>] [--timeout <minutes>] [--dry-run] [--json]`
  - Performs a pre-flight concurrency limit check against `concurrency-limit` before spawning (skipped on `--dry-run`) and fails fast with `concurrency_limit_reached` instead of queuing a pending thread when the global or target host limit is full.
  - On `--backend codex`, verifies that `HEAD` is pushed, wraps the task with Codex branch/read-only safety rules, and spawns a native `codex-cloud` child thread directly.
  - On `--backend claude`, spawns a visible `claude-code` relay child thread that runs `bb cloud-worker start --backend claude` and polls `mcp__claude-code-remote__list_events` on a stepped schedule (`60s` -> `90s` -> `120s` at the default `pollIntervalSeconds: 90`).
- `bb cloud-worker start --task-file <path> --name <name> (--branch <branch> | --read-only) [--backend claude|codex] [--env <envId>] [--tier standard|heavy] [--model <model>] [--effort <level>] [--cwd <path>] [--dry-run] [--json]` verifies that `HEAD` is pushed to the remote, prepends mandatory safety rules and configured extra rules, runs the selected cloud backend, and records the run. Remains available for scriptable CLI runs and one-off Codex `--env` overrides.
- `bb cloud-worker resume --session <id> (--message <text> | --message-file <path>) [--backend codex|claude] [--effort <level>] [--cwd <path>] [--dry-run] [--json]` sends a follow-up turn to an existing CLI Codex Cloud session (keeping the thread's saved model and environment; or prints the direct `claude -p ... --cloud` hint when `--backend claude` is passed).
- `bb cloud-worker list [--backend claude|codex] [--limit 1..100] [--json]` lists recorded CLI runs (`source: "cli"`) merged with native `codex-cloud` threads (`source: "provider"`, including thread status) newest first. Passing `--backend claude` excludes native `codex-cloud` threads; `--backend codex` includes both CLI Codex runs and native `codex-cloud` threads.

## Settings

Configure defaults in **Settings -> Installed plugins -> Cloud Worker** or through `bb plugin config cloud-worker`.

- `defaultBackend` — **Default cloud backend** (default `claude`, options `claude` or `codex`)
- `standardModel` — **Claude standard model** (default `sonnet`) and `standardEffort` — **Claude standard effort** (default `medium`)
- `heavyModel` — **Claude heavy model** (default `opus`) and `heavyEffort` — **Claude heavy effort** (default `high`)
- `relayModel` — **Claude relay child model** (default `claude-haiku-5-5`) and `relayEffort` — **Claude relay child effort** (default `medium`)
- `codexStandardModel` — **Codex standard model** (default `gpt-6.2-sol`) and `codexStandardEffort` — **Codex standard effort** (default `medium`)
- `codexHeavyModel` — **Codex heavy model** (default `gpt-6.3-astra`) and `codexHeavyEffort` — **Codex heavy effort** (default `high`)
- `codexEnvId` — **Codex Cloud environment ID** (default empty, optional Codex Cloud `--env` ID)
- `pollIntervalSeconds` — **Claude poll interval (seconds)** (default `90`, range `15` to `600`; base interval for stepped Claude relay polling: default `90` polls at `60s`, `90s`, then `120s`)
- `timeoutMinutes` — **Timeout (minutes)** (default `60`, range `1` to `360`)
- `extraRules` — **Extra coordinator rules** (multiline text, max `4096` characters)

Settings changes take effect on the next CLI invocation or provider turn without reloading the plugin, and changing `codexStandardModel`, `codexStandardEffort`, or `codexHeavyModel` updates the live `codex-cloud` model catalog immediately.

## Development

```bash
npm run typecheck
npm test
bb plugin build
bb plugin doctor
```

## Security and license

- Security model and vulnerability reporting: [SECURITY.md](./SECURITY.md)
- License: [MIT](./LICENSE)
