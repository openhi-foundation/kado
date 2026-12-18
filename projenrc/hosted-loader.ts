import { existsSync } from "node:fs";
import { join } from "node:path";
import type { NodeProject } from "projen/lib/javascript";
import type { TypeScriptProject } from "projen/lib/typescript";

export interface HostedContext {
  readonly BUN_VERSION: string;
  readonly NODE_VERSION: string;
  readonly disableChildInstall: (project: NodeProject) => void;
}

type DefineHosted = (root: TypeScriptProject, context: HostedContext) => void;

type HostedModule = { readonly defineHosted: DefineHosted };

const isDefineHosted = (value: unknown): value is DefineHosted =>
  typeof value === "function";

const isHostedModule = (value: unknown): value is HostedModule =>
  !!value &&
  typeof value === "object" &&
  "defineHosted" in value &&
  isDefineHosted(value.defineHosted);

/** Return whether a workspace directory exists in this checkout. */
export const hasWorkspace = (dir: string): boolean =>
  existsSync(join(__dirname, "..", dir));

/** Load hosted-only projen definitions when this checkout has them. */
export const loadHosted = (
  root: TypeScriptProject,
  context: HostedContext,
): void => {
  if (!existsSync(join(__dirname, "hosted.ts"))) {
    return;
  }

  // A variable specifier keeps the optional module out of public type checks.
  const hostedFile = "./hosted";
  const hosted: unknown = require(hostedFile);

  if (!isHostedModule(hosted)) {
    throw new Error("projenrc/hosted.ts does not export defineHosted");
  }

  hosted.defineHosted(root, context);
};
