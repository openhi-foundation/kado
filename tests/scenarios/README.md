# `@kado/scenarios`

End-to-end integration scenarios that exercise the coordinator, worker, GitHub/Slack integrations, and recovery loops against DynamoDB Local and fake external services.

## Development

```bash
bun run test
```

Requires Docker (or Java with `KADO_DYNAMODB_LOCAL_JAR`) for DynamoDB Local. See the root [README.md](../../README.md) for setup.
