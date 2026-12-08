# Install a local worker

Turn any macOS or Linux machine into a Kado worker in three commands (no git checkout or Node required):

```bash
curl -fsSL https://dist.openhi.org/kado/install.sh | sh
kado auth login
kado worker setup
```

## 1. Install the CLI

The installer downloads a single self-contained binary for macOS (Apple Silicon or Intel) or Linux (`x86_64` or `arm64`), verifies its SHA-256 checksum, and links `~/.local/bin/kado`.

- Installs under `~/.openhi/kado/<version>` with `~/.openhi/kado/current` pointing to the active version.
- Set `KADO_DIST_BASE` to install from a custom mirror.

## 2. Sign in

`kado auth login` opens a GitHub device flow in your browser (works over SSH) and saves a 30-day session to `~/.kado/session.json`.

- Defaults to OpenHI Cloud (`https://api.kado.openhi.org`).
- For a self-hosted install, pass `--url https://<your-api-url>` or set `KADO_HOST`.
- Check or end your session with `kado auth status` and `kado auth logout`.

## 3. Set up the worker

`kado worker setup` walks through container runtime, image, model keys, and pool assignment. Organizations define roles in `.github/kado/roles/<name>.md` (`kado roles list <org>`), and Kado routes tasks to workers that match the role's size and tooling.

### Containers & worker image

Agents never run directly on your host. `kado worker start` launches `kado-worker:local` inside Docker or OrbStack, mounting only `~/.kado`, a dedicated Docker work volume, and read-only copies of any repos you enroll with `--repo`.

- **Runtime:** Install OrbStack (`brew install --cask orbstack`), Docker Desktop, or Docker Engine. Run `kado worker check` to verify readiness.
- **Image:** Build `kado-worker:local` from a Kado checkout (`docker build --build-arg AGENTS=claude,codex,opencode -f infra/worker/Dockerfile -t kado-worker:local .`) or tag an image published by your operator (`--image <image>`).

### Model keys

The worker's local model proxy injects credentials so the agent never sees raw API keys. Export `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, or `OPENROUTER_API_KEY` before starting the worker.

- **Claude subscription:** Run `claude setup-token` and export the token as `CLAUDE_CODE_OAUTH_TOKEN` (valid 1 year), or pass `kado worker start --claude-login` to borrow your current local login.
- **Local models:** Setup auto-detects Ollama (`11434`), LM Studio (`1234`), and vLLM/Unsloth (`8000`/`8888`) and runs local tasks with OpenCode via `host.docker.internal`.

### Egress proxy

`kado worker start` runs a Squid egress sidecar (`kado-egress:local`, built from `infra/egress`) using your org's allowlist. It logs off-list hosts by default; set `"container": { "egress": { "enforce": true } }` in `worker.json` to block them.

### Approval & background service

Org admins enroll immediately; other members wait for an admin to run `kado worker approve <id>` (check pending requests with `kado worker requests`). Setup also installs a login service (macOS LaunchAgent or Linux systemd user unit) managed via `kado worker service start|stop|status|uninstall`, with logs in `~/.kado/logs`.

### Non-interactive setup

```bash
kado worker setup --yes --pool my-pool --sizes small --local --local-model qwen3:8b
kado worker setup --yes --pool my-pool --sizes small,medium,large --no-local --tooling browser
```

Useful flags: `--name`, `--no-service`, `--no-accelerator-lock`, `--docker <cmd>`, `--tooling browser,figma`.

## Pause, update, and uninstall

- **Pause/resume:** `kado worker pause` and `kado worker resume` (active runs finish first; local-model runs also respect the accelerator lock).
- **Update:** `kado update` (or `kado update --check` / `kado update --wait`).
- **Uninstall:**
  ```bash
  kado worker service uninstall
  rm -rf ~/.openhi/kado ~/.local/bin/kado ~/.kado
  ```
  Admins can revoke any worker with `kado worker revoke <workerId>`.
