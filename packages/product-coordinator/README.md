# `@kado/product-coordinator`

The coordinator's half of a product: `coordinatorOptionsOf`, `memoryProvidersOf`, `boardAdaptersOf`, `modelProvidersOf`, `memoryPolicyOf` and `egressControlsOf` hand a product's roles, audit hooks, memory providers, board adapters, model providers, memory policy and egress controls to `@kado/coordinator`. A worker uses `@kado/product` alone, which has no coordinator in it.

See [docs/products.md](../../docs/products.md).

## Development

```sh
bun run build
```
