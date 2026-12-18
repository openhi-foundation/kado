import { z } from "zod";
import type { RoleDefinition } from "./roles";

/**
 * Writing to Figma for a Kado org's Designer. Figma's REST API only reads,
 * so writes go through Figma's MCP server when the org's Figma account has
 * its write tools, or through a plugin job when it doesn't. Either way the
 * coordinator makes the call with the org's Connection token and the worker
 * never holds it; the Connection's scope is what limits where it may write.
 */

/** A Figma file key, as in figma.com/design/<key>/…. */
export const FigmaFileKey = z.string().regex(/^[A-Za-z0-9]{10,64}$/);

/** A Figma project id, as in figma.com/files/project/<id>/…. */
export const FigmaProjectId = z.string().regex(/^\d{1,20}$/);

/**
 * What an org's owner lets Kado write to. `add` (the default) only puts new
 * pages and frames in the files and never changes a frame. `edit` also lets
 * it update frames Kado made itself, never ones people made.
 */
export const FigmaWriteScope = z
  .object({
    files: z.array(FigmaFileKey).max(50).default([]),
    projects: z.array(FigmaProjectId).max(20).default([]),
    mode: z.enum(["add", "edit"]).default("add"),
  })
  .refine((s) => s.files.length + s.projects.length > 0, {
    message: "name at least one file or project",
  });
export type FigmaWriteScope = z.infer<typeof FigmaWriteScope>;

/** How a write reaches Figma, as found for an org's account. */
export const FIGMA_WRITE_METHODS = ["mcp", "plugin", "none"] as const;
export type FigmaWriteMethod = (typeof FIGMA_WRITE_METHODS)[number];

/** The most frames one call makes, and the longest side of one. */
export const MAX_FIGMA_FRAMES_PER_CALL = 6;
export const MAX_FIGMA_FRAME_SIDE = 4000;

/** Whether a role may call `figma_write`; explicit capability overrides role name. */
export const mayWriteFigma = (
  role: string | Pick<RoleDefinition, "name" | "canWriteFigma"> | undefined,
): boolean => {
  if (!role) {
    return false;
  }

  if (typeof role === "string") {
    return role.toLowerCase() === "designer";
  }

  if (role.canWriteFigma !== undefined) {
    return role.canWriteFigma;
  }

  return role.name.toLowerCase() === "designer";
};
