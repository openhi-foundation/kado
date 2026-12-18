# `@kado/coordinator`

The Kado coordinator: webhook ingress, task dispatch, worker leases, recovery sweeps, GitHub and Slack integrations, Kado orgs, organization memory, GFL workflow runner, and outbound publishing. Runs on AWS Lambda or locally against DynamoDB Local.

## Migrating Figma API reads

<!-- Figma.get signature and response handling in src/figma.ts -->
Replace `figma.get<T>(token, path)` with `figma.get(token, path, schema)`.
Pass a synchronous Zod schema for the fields you use. The return type comes
from the schema, so callers no longer supply a separate response type.

```ts
import { z } from "zod";

const file = await figma.get(token, `/v1/files/${fileKey}?depth=1`, z.object({
  name: z.string(),
}));
```

HTTP failures still throw `FigmaError`. A successful response with malformed
JSON or a shape that doesn't match the schema rejects before returning data.

## Development

```bash
bun run test
bun run build
```

See [docs/architecture.md](../../docs/architecture.md) for storage layout and run flow.
