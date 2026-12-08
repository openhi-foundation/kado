# `@kado/coordinator`

The Kado coordinator: webhook ingress, task dispatch, worker leases, recovery sweeps, GitHub and Slack integrations, Kado orgs, organization memory, GFL workflow runner, and outbound publishing. Runs on AWS Lambda or locally against DynamoDB Local.

## Development

```bash
bun run test
bun run build
```

See [docs/architecture.md](../../docs/architecture.md) for storage layout and run flow.
