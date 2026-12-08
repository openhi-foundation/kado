# `@kado/protocol`

Shared TypeScript types, Zod schemas, lifecycle rules, egress rules, decoy helpers, and outbound secret scanner used by the coordinator, worker, CLI, and agent adapters. Has zero AWS or GitHub SDK dependencies.

## Development

```bash
bun test
bun run build
```

See [docs/architecture.md](../../docs/architecture.md) for how `@kado/protocol` fits into Kado.
