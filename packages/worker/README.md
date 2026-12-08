# `@kado/worker`

The Kado worker: polls the coordinator, claims tasks under a lease, prepares clean git worktrees, runs the local guard server, model proxy, and isolated QA browser bridge, and uploads git bundles and reports. Workers never push directly to GitHub.

## Development

```bash
bun test
bun run build
```

See [docs/install.md](../../docs/install.md) and [docs/security.md](../../docs/security.md).
