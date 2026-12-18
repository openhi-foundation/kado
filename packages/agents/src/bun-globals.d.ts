/**
 * The Bun globals this Bun-running package uses. Declaring the small surface
 * Kado needs keeps bun-types' node:fs overrides out of the TypeScript project
 * that lint type-checks the specs against.
 */
type KadoBun = {
  readonly YAML: {
    parse(input: string): unknown;
  };
  readonly CryptoHasher: new (algorithm: "sha256") => {
    update(data: string): void;
    digest(encoding: "hex"): string;
  };
  readonly markdown: {
    render(text: string, options: Record<string, unknown>): unknown;
  };
};
