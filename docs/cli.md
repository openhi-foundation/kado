# Kado CLI overview

Use the CLI to ask about work, contribute a computer to a worker pool, or operate a self-hosted installation. If your team already runs Kado, you can use chat without Docker, a source checkout, or a worker on your computer.

## Install the CLI

### macOS and Linux

Use a shell with `sh`.

```bash
curl -fsSL https://dist.openhi.org/kado/install.sh | sh
kado --version
```

### Windows x64

Check [Windows installation](install.md#windows-x64) for a release with the PowerShell installer or a WinGet package. After installation, open a new terminal and run `kado --version`. If you have several copies, `Get-Command kado -All` shows which one runs first.

[Windows Terminal](https://learn.microsoft.com/en-us/windows/terminal/) supports Kado’s full-color banner and Unicode borders. Try `kado --help`. If characters are missing, set `$env:KADO_ASCII = "1"` for ASCII artwork. Set `$env:NO_COLOR = "1"` to turn off color. Both settings apply to the current PowerShell session.

## Ask about your team's work

For OpenHI Cloud, sign in with GitHub and ask about your connected board.

```bash
kado login
kado auth status
kado chat "Which cards are waiting for someone to review them?"
kado chat --continue "Which of those are for vendor renewals?"
```

For a self-hosted team, replace the example URL with your installation's API URL. Give the profile a unique name so you can switch between installations.

```bash
kado login --url https://kado.example.com --profile work
kado chat --profile work "What is waiting for approval?"
```

The first profile you sign into stays the default. If you belong to multiple organizations, add `--org acme` to a chat command with your Kado org ID. See [Kado chat](chat.md) for profile selection, conversations, confirmations, and JSON output. Try [your first task](first-task.md) when you're ready to request a deliverable.

## Choose a command

| Goal | Command | What to look for |
| --- | --- | --- |
| Find commands for your installation | `kado --help` | The list depends on your sign-in and operator configuration. |
| Check a specific option | `kado worker setup --help` | Flags supported by this copy of the CLI. |
| Find shared procedures | `kado org skills list acme` | On builds with `kado org skills`, use your org ID to browse the [skill library](roles.md#share-skills-across-the-organization). |
| Connect a computer | `kado worker setup` | Follow [Install a local worker](install.md) first for images, models, and enrollment. |
| Check the worker | `kado worker check` | Runtime and image checks. See the version differences below. |
| Check the background service | `kado worker service status` | macOS and Linux only. On Windows use `kado worker start` in the foreground. |
| Stop taking new work | `kado worker pause` | Active work can finish. Use `kado worker resume` to accept new work. |
| Review enrollment requests as an admin | `kado worker requests` | Verify the person, machine, pool, and work sizes before using `kado worker approve <requestId>` or `kado worker deny <requestId>`. |
| Check for a newer binary | `kado update --check` | Use `kado update --wait` for installer-managed copies. For WinGet use `winget upgrade --id OpenHI.Kado --exact`. |

## Check your version

The [published CLI](releasing.md) and the source checkout can differ. Use `kado --version` and command help before following examples.

- **CLI 0.2.2** requires `kado login` before worker setup. Its worker check verifies the container runtime and worker image. A successful check alone doesn't confirm enrollment.
- **Source builds with guided setup** include `kado guide`. Try `kado guide quickstart`, `kado guide sizes`, `kado guide models`, `kado guide containers`, or `kado guide credentials`. Interactive setup can sign you in. The expanded worker check also reports enrollment, pending approval, and coordinator connectivity.

If `kado` is missing after install, add `~/.local/bin` to your shell's `PATH`. If the wrong board appears, check `kado auth status` and specify both `--profile` and `--org`. If no pool is available, ask the operator to check your organization's pool assignment.

## Operate an installation

Operator commands use the installation's admin credentials. A personal sign-in to OpenHI Cloud gives you access to your team's work. OpenHI manages the installation.

1. [Deploy or attach to an AWS installation](self-hosting.md). Deployment needs the CLI built in the source checkout.
2. Run `kado pool list` and `kado worker list` to check which computers can take work.
3. Use `kado roles list acme` and `kado org spend acme` with your org ID to check roles and spending. See [models](models.md) for routing and [board automation](board-automation.md) for work triggers.
4. Run `kado doctor` for local diagnostics and `kado migrate status` to check for pending data migrations.
