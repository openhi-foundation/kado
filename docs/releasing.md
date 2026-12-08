# Releasing

Kado follows [semantic versioning](https://semver.org). Each release publishes a `vX.Y.Z` tag, a GitHub Release, prebuilt `kado` CLI binaries at `https://dist.openhi.org/kado/`, and two `linux/arm64` container images on GHCR (`ghcr.io/openhi-foundation/kado-worker` and `ghcr.io/openhi-foundation/kado-egress`).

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
2. Run the `release-cli` workflow for `X.Y.Z` to publish signed macOS and Linux binaries and `SHA256SUMS` to `dist.openhi.org`.
3. Tag the release commit `vX.Y.Z` on `openhi-foundation/kado`. The `release` workflow smoke-tests the binaries, publishes the GHCR images, verifies checksums, and creates the GitHub Release.
4. *(First release only)* Make `kado-worker` and `kado-egress` packages public in GitHub Package settings so Fargate tasks can pull them without credentials.

### Dry-run locally or in CI

Trigger the `release` workflow manually with a test version (for example `0.0.0`) to build, smoke-test, and preview release notes without publishing, or run locally:

```bash
scripts/release-cli.sh X.Y.Z linux-x64 && scripts/smoke-cli.sh X.Y.Z && DRY_RUN=1 scripts/github-release.sh X.Y.Z
```
