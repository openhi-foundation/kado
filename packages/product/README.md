# `@kado/product`

The composition layer for products built on Kado. `defineProduct` takes a product's own roles, controls, connectors, memory providers and engines, checks them, and the helpers (`engineRegistryOf`, `egressHostsOf`, `runControls`) hand them to the worker without forking Kado (`@kado/product-coordinator` hands them to the coordinator).

See [docs/products.md](../../docs/products.md).

## Development

```sh
bun run build
```
