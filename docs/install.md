# Install a local worker

Use a macOS, Linux, or Windows computer to run tasks for your team. Workers need a container runtime, model access, and an active pool assigned to a GitHub organization you belong to. If you only want to request or review work, follow the [CLI guide](cli.md) and stop after chat.

## 1. Install the CLI

### macOS and Linux

Use macOS on Apple Silicon or Intel, or Linux on `x86_64` or `arm64`.

```bash
curl -fsSL https://dist.openhi.org/kado/install.sh | sh
kado --version
kado worker setup --help
```

The installer verifies the binary's SHA-256 checksum and puts a launcher in `~/.local/bin`. Add that directory to `PATH` if needed. The active version is linked at `~/.openhi/kado/current`. Set `KADO_DIST_BASE` to use a custom mirror.

### Windows x64

Check the [release assets](https://github.com/openhi-foundation/kado/releases) for both `install.ps1` and `kado-X.Y.Z-windows-x64.exe`. CLI 0.2.2 predates Windows support. If no release lists both files, the Windows installer is not yet available.

When both files are present, follow the PowerShell command in that release's notes using Windows PowerShell 5.1 or PowerShell 7 or later. Then check the installation.

```powershell
kado --version
kado worker setup --help
```

The installer checks the SHA-256 and version, installs `kado.exe` in `$HOME\.local\bin`, and adds that folder to your current and user PATH. It keeps versions under `$HOME\.openhi\kado`. The CLI runs without WSL, Git Bash or administrator access. For a mirror, set `$env:KADO_DIST_BASE` before installation and updates.

**WinGet** is an alternative once `winget show --id OpenHI.Kado --exact` finds the package. Catalog approval is separate from the CLI release. Choose one installation method.

```powershell
winget install --id OpenHI.Kado --exact
```

Open a fresh terminal after WinGet installation. If you have multiple copies, use `Get-Command kado -All` to check which one runs.

## 2. Sign in

For OpenHI Cloud, run the following commands and follow the GitHub device prompt in a browser.

```bash
kado login
kado auth status
```

For a self-hosted installation, use `kado login --url https://kado.example.com --profile work` with your API URL. Add `--profile work` to the setup command below. [Profiles](chat.md#more-than-one-installation) are saved in `~/.kado/profiles.json`.

## 3. Prepare the worker

Agents run inside the worker container. Choose a [model](models.md) your team allows.

- **Local model.** Start Ollama, LM Studio, vLLM, or Unsloth and load a model. Setup checks ports `11434`, `1234`, `8000`, and `8888`. For a different address, pass the full OpenAI-compatible base URL, for example `--local-model-url http://127.0.0.1:1234/v1`. Local tasks run with OpenCode and share an accelerator lock by default.
- **Paid model.** Export the appropriate variable in the shell that starts the worker, such as `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, or `OPENROUTER_API_KEY`. The worker's model proxy supplies credentials to the provider. Keep secrets out of cards and chat.

### macOS and Linux worker

Start OrbStack, Docker Desktop, or Docker Engine. Choose the instructions for your CLI version.

#### CLI 0.2.2

This version checks for existing images. It also checks for OpenCode on the host when selecting a local model. Prepare both images before enrollment. The CLI and container images have separate [releases](releasing.md). If you already maintain a custom `kado-egress:local` image, run only the first line to keep that tag.

```bash
docker pull ghcr.io/openhi-foundation/kado-worker:latest
docker pull ghcr.io/openhi-foundation/kado-egress:latest
docker tag ghcr.io/openhi-foundation/kado-egress:latest kado-egress:local
```

The last command assigns the proxy image the local name that CLI 0.2.2 expects.

Start in the foreground so the worker inherits model credentials from your shell. The background service in 0.2.2 doesn't save those keys.

```bash
kado worker setup --image ghcr.io/openhi-foundation/kado-worker:latest --no-service
kado worker check
kado worker start
```

A successful check verifies the runtime and worker image. Watch the startup output for enrollment, approval, and proxy messages. For a pending request on a non-default profile, use `KADO_PROFILE=work kado worker start` from outside a pinned repository.

#### Source builds with guided setup

Use this path if your CLI lists `kado guide` and setup supports `--no-pull`. From the root of a built checkout, substitute `bun packages/cli/lib/main.js` for `kado`.

```bash
kado worker setup
kado worker check
```

Interactive setup walks through sign-in, containers and images, model access, pool and work size, then review. Type `?` where offered or use the [built-in guides](cli.md#check-your-version). Set `NO_COLOR=1` to disable color or `KADO_ASCII=1` for ASCII borders. Setup can reuse a pending request for the same pool. The expanded check reports pending approval until the worker enrolls.

- **Images.** Setup prefers local builds (`kado-worker:local` and `kado-egress:local`) and can pull the published images. If Docker was stopped, `kado worker start` waits for it. Use `--image` and `--egress-image` to select images or `--no-pull` to skip downloads during setup and later starts. Host agent CLIs are optional. Mount a local repository read-only with `--repo name=path` when needed.
- **Service keys.** Interactive setup asks before saving shell keys to `~/.kado/worker.env` with mode `0600`. Shell values take precedence on startup. Remove a saved key with `kado worker service clear-keys MY_KEY`. For a Claude subscription, export the token from `claude setup-token` as `CLAUDE_CODE_OAUTH_TOKEN` or pass `--claude-login` to setup, service install, or start.
- **Authenticated local models.** Use a distinct variable per server and pass its name, for example `kado worker setup --local-model-url http://127.0.0.1:1234/v1 --api-key-env MY_KEY`. Discovery sends no credentials. Switching servers clears the selection and authenticated requests refuse redirects.

For unattended setup, sign in first. With `--yes`, specify the server URL when using `--api-key-env`. Setup saves detected model keys automatically when installing a service. This example uses `--no-service` to keep keys in the shell. Replace the pool and model names, then run `kado worker start`.

```bash
kado worker setup --yes --pool my-pool --sizes tiny,small --local --local-model qwen3:8b --no-service
```

### Windows worker without WSL

To run a worker without WSL, install [Docker Desktop for Windows](https://docs.docker.com/desktop/setup/install/windows-install/) with **Linux containers**. Choose **Hyper-V** on supported Windows editions with an all-users installation, or **Docker VMM** on a supported x64 PC. Enabling virtualization and Windows features may require an administrator and a restart. Start Docker Desktop and reopen PowerShell.

```powershell
docker version --format '{{.Server.Os}}'
```

Continue when the command prints `linux`. If it prints `windows`, switch Docker Desktop to Linux containers. Choose a local model or set a provider key in this PowerShell session. In PowerShell 7.1 or later, you can use `$env:OPENAI_API_KEY = Read-Host -MaskInput "OpenAI API key"`.

```powershell
kado worker setup
kado worker check
kado worker start
```

Setup can pull both images. Allow Docker Desktop to share your Kado state folder and any repository folders you select. Quote paths with spaces, for example `--repo "app=C:\My Projects\app"`. An explicit `--accelerator-lock` uses an absolute Linux path inside the container.

Windows runs the worker in the foreground. Keep the window open while waiting for approval and running tasks. Use another window for `kado worker pause` or `kado worker resume`. Stop with Ctrl+C once: a run under way gets up to 100 seconds to finish and is then handed back to the queue. Setup leaves provider keys in the current shell, so supply them again when starting in a new window.

## Work sizes

Guided setup asks for a [maximum work size](models.md#choose-a-work-size). The suggested maximum is `small` for local models and `large` for paid models. Choosing `large` includes every size from `tiny` through `large`. With `--sizes`, list the exact sizes you want. Kado also checks the role's tooling requirements.

## Egress proxy

The laptop's Squid sidecar logs off-list hosts by default. CLI 0.2.2 can start without the proxy if its image is missing, even when enforcement was requested. If enforcement is required, use a build with guided setup and configure `"container": { "egress": { "enforce": true } }` in `worker.json`. That build blocks off-list hosts and refuses to start if the enforced proxy is unavailable. See [Security](security.md).

## Approval and service

Admins of all organizations served by a pool enroll immediately. Other members need approval. Give the request ID to an admin who can check `kado worker requests` and run `kado worker approve <requestId>`. Leave the worker running while it waits.

On macOS and Linux, setup normally installs a LaunchAgent or systemd user service. If you used `--no-service` on either platform, stop the foreground worker before installing a service with `kado worker service install`. Confirm the service has model access. Check `kado worker service status` and `~/.kado/logs` for startup errors.

## Pause, update, and uninstall

- Pause new work with `kado worker pause` and resume with `kado worker resume`. Active runs finish first.
- Check for updates with `kado update --check`. For PowerShell or shell installs, run `kado update --wait` to update after active work finishes. Restart a foreground worker to pick up the new version. For WinGet, stop the worker after active work finishes and run `winget upgrade --id OpenHI.Kado --exact`.
- To retire a machine, stop the foreground process or run `kado worker service uninstall` on macOS or Linux. Ask the operator to revoke its identity with `kado worker revoke <workerId>`. Review `~/.kado` separately because it can also hold other profiles and operator settings.
- Uninstall WinGet copies with `winget uninstall --id OpenHI.Kado --exact`. For script installs, remove `~/.local/bin/kado` (`$HOME\.local\bin\kado.exe` on Windows) and the versions under `~/.openhi/kado`. Keep the bin folder on PATH if other tools use it.
