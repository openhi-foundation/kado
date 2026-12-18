/**
 * The Bun globals this Bun-running package uses. Declaring the small surface
 * Kado needs keeps bun-types' node:fs overrides out of the TypeScript project
 * that lint type-checks the specs against.
 */
type KadoBun = {
  readonly Glob: new (pattern: string) => {
    scan(options: {
      readonly cwd?: string;
      readonly onlyFiles?: boolean;
      readonly dot?: boolean;
      readonly followSymlinks?: boolean;
    }): AsyncIterable<string>;
  };
  file(path: string): {
    arrayBuffer(): Promise<ArrayBuffer>;
  };
};
