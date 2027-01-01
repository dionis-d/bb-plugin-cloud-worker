# Cloud Worker for BB

Run builds, tests, and coding tasks in Claude Cloud or Codex Cloud so your machine stays free for local work.

## Why use Cloud Worker

- **Zero local CPU or memory load.** Heavy test suites, builds, and isolated implementation tasks run in fresh cloud Linux containers instead of slowing down your PC.
- **Use both Claude and Codex quotas.** Run work on Anthropic's Claude Cloud (`claude --cloud`) or OpenAI's Codex Cloud (`codex exec --cloud`) from one plugin, so you can switch backends whenever one plan hits a usage limit.
- **Native `codex-cloud` threads in BB.** Pick **Codex Cloud** directly in the BB provider picker. Turn 1 starts a remote Codex Cloud session, and every reply in the thread resumes the same session automatically.
- **Safe by default.** Refuses unpushed commits before launch, prepends branch or read-only coordinator rules so workers never push to `main` or `master`, checks BB concurrency limits before spawning, and classifies rate-limit or auth errors for BB retries.

## Quick start

### 1. Install in BB

Install **Cloud Worker** from the [BB Marketplace](https://getbb.app/marketplace/cloud-worker) or from the CLI:

```bash
bb plugin install github:dionis-d/bb-plugin-cloud-worker
```

### 2. Verify local CLI readiness

```bash
bb cloud-worker status
```

This checks your active settings, `codex-cloud` provider registration, `claude` and `codex` CLI sign-in state, and available BB concurrency slots.

### 3. Run your first cloud task

**Option A: Open a native Codex Cloud thread in BB**

Select **Codex Cloud** in the BB new-thread provider picker, or spawn one from any thread:

```bash
bb thread spawn --parent-self --provider codex-cloud --model gpt-6.2-sol --reasoning-level medium --prompt "Run the full test suite and report any failures."
```

**Option B: Delegate a task file to Claude Cloud or Codex Cloud**

Push your current commit to GitHub, write a short Markdown task file, and run:

```bash
# Read-only check on Claude Cloud
bb cloud-worker spawn --backend claude --task-file task.md --name test-gate --read-only

# Feature branch work on Codex Cloud with a stronger model
bb cloud-worker spawn --backend codex --task-file task.md --name api-fix --branch feat/api-fix --model gpt-6.3-astra --effort high
```

## Requirements

| Requirement | Needed for |
| --- | --- |
| Anthropic account + signed-in `claude` CLI | Claude Cloud (`--backend claude`) |
| OpenAI ChatGPT/Codex account + `codex login` | Codex Cloud (`codex-cloud` provider and `--backend codex`) |
| GitHub remote (`origin`) | Both backends (cloud containers clone from GitHub rather than uploading local files) |

## Native `codex-cloud` provider

Cloud Worker registers `codex-cloud` (**Codex Cloud**) on hosts where `codex` is installed:

- **Multi-turn resume.** Replies in the BB UI or via `bb thread tell <threadId>` run `codex exec resume --cloud --json` against the thread's saved Codex session ID.
- **Dynamic model catalog.** Ships with `gpt-6.2-sol`, `gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`, and `gpt-6-luna` (each supporting `low`, `medium`, `high`, `xhigh`, and `max` effort). Changing `codexModel` or `codexEffort` in Settings updates the default selection live, including custom model slugs.
- **Error classification and health checks.** Maps rate limits (`429`), auth failures (`401`), overloads (`503`), connection errors, and context-window errors onto `provider.error` for BB's retry and sign-in handling.

## CLI commands

Run `bb cloud-worker <command> --help` for all options.

| Command | What it does |
| --- | --- |
| `bb cloud-worker status [--json]` | Checks settings, `codex-cloud` provider, local Claude and Codex CLIs, and BB concurrency slots. |
| `bb cloud-worker config [--json]` | Prints the active Cloud Worker settings. |
| `bb cloud-worker spawn ...` | Checks concurrency limits, then spawns a native `codex-cloud` child thread (`--backend codex`) or a visible `claude-code` relay child (`--backend claude`) with stepped event polling (`60s`, `90s`, `120s`). |
| `bb cloud-worker start ...` | Launches a Claude Cloud or Codex Cloud session directly from the current thread (supports `--dry-run` and one-off Codex `--env` overrides). |
| `bb cloud-worker resume ...` | Sends a follow-up message (`--message` or `--message-file`) to an existing CLI Codex Cloud session. |
| `bb cloud-worker list [--backend claude\|codex] [--limit 1..100]` | Lists recorded CLI runs and native `codex-cloud` threads newest first. |

## Settings

Configure defaults in **Settings > Installed plugins > Cloud Worker** or with `bb plugin config cloud-worker`.

| Setting | Default | Purpose |
| --- | --- | --- |
| `defaultBackend` | `claude` | Backend used when `--backend` is omitted (`claude` or `codex`). |
| `claudeModel` | `sonnet` | Default Claude Cloud model (override per run with `--model`). |
| `claudeEffort` | `medium` | Default Claude Cloud reasoning effort. |
| `codexModel` | `gpt-6.2-sol` | Default Codex Cloud model for CLI runs and the BB provider picker. |
| `codexEffort` | `medium` | Default Codex Cloud reasoning effort for CLI runs and the BB provider picker. |
| `codexEnvId` | *(empty)* | Optional Codex Cloud `--env` ID. |
| `timeoutMinutes` | `60` | Maximum minutes a Claude relay or Codex Cloud run waits (`1` to `360`). |
| `extraRules` | *(empty)* | Extra coordinator rules appended after mandatory safety rules (max `4096` chars). |

Changes apply on the next CLI command or provider turn without reloading the plugin.

## Bundled agent skill

Installing the plugin adds the `cloud-worker` skill to BB so agents know when to offload work to the cloud, how to write self-contained task files, how to pass `--model` and `--effort` overrides, and how to verify pushed branches locally before opening a pull request.

## Development

```bash
npm run typecheck
npm test
bb plugin build
bb plugin doctor
```

## Security and license

- Trust model and vulnerability reporting: [SECURITY.md](./SECURITY.md)
- License: [MIT](./LICENSE)
