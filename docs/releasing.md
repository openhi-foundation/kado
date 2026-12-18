# Releasing

Kado follows [semantic versioning](https://semver.org). A complete release includes a `vX.Y.Z` tag, a GitHub Release, prebuilt `kado` CLI binaries at `https://dist.openhi.org/kado/releases/<version>/`, [shell and PowerShell installers](install.md#1-install-the-cli), WinGet manifests, and multi-arch (`linux/arm64` and `linux/amd64`) container images on GHCR (`ghcr.io/openhi-foundation/kado-worker` and `ghcr.io/openhi-foundation/kado-egress`).

## Check which version you have

The standalone CLI and container images are published in separate steps. They can differ while a release is in progress. Check the installed CLI with `kado --version` and the available flags with `kado worker setup --help`. Compare the image tags with the [GitHub releases](https://github.com/openhi-foundation/kado/releases) before pinning them.

See the [CLI guide](cli.md#check-your-version) for the differences between the published binary and guided setup in a source checkout.

## Using published container images

By default, `kado deploy` builds worker and egress images locally and pushes them to your own AWS ECR repository. To use prebuilt GHCR images instead, pin a version in your CDK context:

```json
{
  "kado:workerImage": "ghcr.io/openhi-foundation/kado-worker:X.Y.Z",
  "kado:egressImage": "ghcr.io/openhi-foundation/kado-egress:X.Y.Z"
}
```

*(Note: When `kado:egress` has `enforce: true`, CDK requires locally built ECR images so pulls stay inside your VPC.)*

## Cutting a release (maintainers)

1. Update `CHANGELOG.md` by moving `## [Unreleased]` items under `## [X.Y.Z] - YYYY-MM-DD`.
2. Confirm the distribution maintainers have published the CLI binaries, checksums, installers, and WinGet manifests for the same version. The public release workflow downloads these files. A source update alone does not publish installers.
3. Tag the release commit `vX.Y.Z` on `openhi-foundation/kado`. The `release` workflow smoke-tests the binaries, publishes the GHCR images, verifies checksums, and creates the GitHub Release.
4. *(First release only)* Make `kado-worker` and `kado-egress` packages public in GitHub Package settings so Fargate tasks can pull them without credentials.

Before announcing the release, check the [installer](https://dist.openhi.org/kado/install.sh) in a clean environment, confirm both image tags are available, and run the [workflow example](workflows.md#organization-workflow-registry) with the published CLI. Confirm the example in the public repository also passes.

### Publish to WinGet

The PowerShell installer, update feed and WinGet portable package use the same SHA-256 for `kado-X.Y.Z-windows-x64.exe`. The binary is unsigned. Use the three `OpenHI.Kado*.yaml` files attached to the **published release** or under `https://dist.openhi.org/kado/releases/X.Y.Z/winget/`. A local rebuild can produce a different hash.

1. In a fork of [microsoft/winget-pkgs](https://github.com/microsoft/winget-pkgs), put those three files in `manifests/o/OpenHI/Kado/X.Y.Z/`. Replace `X.Y.Z` with the release version.
2. Run `winget validate --manifest .\manifests\o\OpenHI\Kado\X.Y.Z`. On a clean Windows test machine with local manifests enabled, run `winget install --manifest .\manifests\o\OpenHI\Kado\X.Y.Z`. Open a new terminal and check `kado --version`, `kado login` and `kado worker setup --help`.
3. [Submit the manifests for review](https://learn.microsoft.com/windows/package-manager/package/winget-validation). Verify `winget show --id OpenHI.Kado --exact` lists the version before announcing catalog availability.

### Dry-run locally or in CI

Choose a version with a populated `## [X.Y.Z]` section in `CHANGELOG.md`. The release script uses that section for its notes. In the public repository, run the `release` workflow manually with that version to preview the release without publishing.

For a local preview, run `bun install` first. Replace `X.Y.Z` with the version you chose and use an unused `dist/cli/X.Y.Z` directory. The smoke test runs the binary, so choose the target for your machine (`darwin-arm64`, `darwin-x64`, `linux-arm64`, or `linux-x64`). This example uses Apple Silicon.

```bash
scripts/release-cli.sh X.Y.Z darwin-arm64
scripts/smoke-cli.sh X.Y.Z
DRY_RUN=1 scripts/github-release.sh X.Y.Z
```

To exercise Windows installation and an in-place upgrade, build two versions with `scripts/release-cli.sh 0.0.1 windows-x64` and `scripts/release-cli.sh 0.0.2 windows-x64`. On Windows, run `./scripts/smoke-cli.ps1 0.0.2 0.0.1` in PowerShell 7 with WinGet installed. The test uses a temporary local mirror, checks cleanup after an update and a locked backup, and runs the installer separately in Windows PowerShell 5.1.

Separately, verify [worker setup without WSL](install.md#windows-worker-without-wsl) on Docker Desktop with a test pool. Confirm the worker completes a task and shuts down with Ctrl+C.
