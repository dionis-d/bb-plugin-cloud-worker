# bb-plugin-cloud-worker

Headless BB plugin that configures and runs Claude Cloud (`claude --cloud`) and Codex Cloud (`codex exec --cloud`, `codex exec resume --cloud`) worker sessions, spawns relay child threads, and records runs.

## Commands

Run `bb cloud-worker <command> --help` for full option details.

- `bb cloud-worker config [--json]` prints the active settings from BB Settings.
- `bb cloud-worker start --task-file <path> --name <name> (--branch <branch> | --read-only) [--backend claude|codex] [--env <envId>] [--tier standard|heavy] [--model <model>] [--effort <level>] [--cwd <path>] [--dry-run] [--json]` verifies that `HEAD` is pushed to the remote, prepends mandatory safety rules and configured extra rules, runs the selected cloud backend, and records the run.
  - On `claude`, opens a temporary BB terminal for `claude --cloud`, closes it, and returns `sessionId` and `url`.
  - On `codex`, runs `codex exec --cloud --json -C <cwd> -` with the task piped on stdin, waits for the turn to finish, and returns `sessionId`, `finalMessage`, and `turnCompleted`. Codex Cloud clones `origin`'s default branch and uses ChatGPT Codex quota even when Claude is rate-limited.
- `bb cloud-worker spawn --task-file <path> --name <name> (--branch <branch> | --read-only) [--backend claude|codex] [--env <envId>] [--tier standard|heavy] [--model <model>] [--effort <level>] [--cwd <path>] [--parent-thread <id>] [--timeout <minutes>] [--dry-run] [--json]` spawns a visible relay child thread (`claude-code` for Claude Cloud; configurable `codexRelayProvider` for Codex Cloud).
- `bb cloud-worker resume --session <id> (--message <text> | --message-file <path>) [--backend codex|claude] [--model <model>] [--effort <level>] [--cwd <path>] [--dry-run] [--json]` sends a follow-up turn to an existing Codex Cloud session (or prints the direct `claude -p ... --cloud` hint when `--backend claude` is passed).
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
- `codexRelayProvider` (default `codex`, options `codex`, `antigravity-cli`, `claude-code`)
- `codexRelayModel` (default `gpt-6-luna`) and `codexRelayEffort` (default `low`)
- `pollIntervalSeconds` (default `90`, range `15` to `600`)
- `timeoutMinutes` (default `60`, range `1` to `360`)
- `extraRules` (multiline text, max `4096` characters)

Settings changes take effect on the next CLI invocation without reloading the plugin.

## Development

```bash
npm run typecheck
npm test
bb plugin build
bb plugin doctor
```
