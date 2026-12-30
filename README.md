# bb-plugin-cloud-worker

Headless BB plugin that configures and launches Claude Cloud worker sessions (`claude --cloud`), spawns Claude Code relay child threads for non-Claude coordinators, and records launched runs.

## Commands

Run `bb cloud-worker <command> --help` for full option details.

- `bb cloud-worker config [--json]`: print the active settings from BB Settings.
- `bb cloud-worker start --task-file <path> --name <name> (--branch <branch> | --read-only) [--tier standard|heavy] [--model <model>] [--effort <level>] [--cwd <path>] [--dry-run] [--json]`: verify that `HEAD` is pushed to the remote, prepend mandatory safety rules and configured extra rules, launch `claude --cloud` in a BB terminal, close the terminal, and record the run.
- `bb cloud-worker spawn --task-file <path> --name <name> (--branch <branch> | --read-only) [--tier standard|heavy] [--model <model>] [--effort <level>] [--cwd <path>] [--parent-thread <id>] [--timeout <minutes>] [--dry-run] [--json]`: spawn a visible `claude-code` relay child thread that starts the cloud session and polls `mcp__claude-code-remote__list_events` until completion.
- `bb cloud-worker list [--limit 1..100] [--json]`: list recorded cloud runs newest first.

## Settings

Configure defaults in **Settings -> Installed plugins -> Cloud Worker** or through `bb plugin config cloud-worker`:

- `standardModel` (default `sonnet`) and `standardEffort` (default `medium`)
- `heavyModel` (default `opus`) and `heavyEffort` (default `high`)
- `relayModel` (default `claude-haiku-5-5`) and `relayEffort` (default `medium`)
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
