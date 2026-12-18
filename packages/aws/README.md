# `@kado/aws`

AWS implementations of Kado's cloud-agnostic interfaces: storage, secrets, compute pools, artifacts, billing and egress. `@kado/coordinator` defines those interfaces and keeps the AWS SDK out; this package supplies the AWS adapters.

## Adapter registration

Each implementation lives in its own module and exports an `AwsAdapterRegistration` built with `defineAwsAdapter`: a stable `id` and a `create` factory. The public entry point (`src/index.ts`) re-exports the registrations an installation can choose from. A composition root (the CLI, a Lambda runtime or CDK) picks the adapters it needs and passes them to `@kado/coordinator`; importing `@kado/aws` has no side effects, and the coordinator never imports it.

The entry point is empty until the implementation cards land.

## Development

```bash
bun test
bun run build
```