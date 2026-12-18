import { z } from "zod";
import type { RoleDefinition } from "./roles";

/**
 * Image generation for runs: the coordinator calls an image model in Kado's
 * own account and hands the pictures back, so the worker never holds a
 * credential or reaches a new host. Which runs may use it, and how much.
 */

/** The role that may generate images by default. */
export const DESIGNER_ROLE = "designer";

/** What one run may generate unless its organization's settings say less. */
export const DEFAULT_IMAGES_PER_RUN = 8;
export const DEFAULT_IMAGE_BYTES_PER_RUN = 16 * 1024 * 1024;

/** The most any setting can raise those to. */
export const MAX_IMAGES_PER_RUN = 30;
export const MAX_IMAGE_BYTES_PER_RUN = 64 * 1024 * 1024;

/** The most one call returns, and the largest picture it may return. */
export const MAX_IMAGES_PER_CALL = 2;
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

/** The largest image a run may send to be varied or edited. */
export const MAX_SOURCE_IMAGE_BYTES = 4 * 1024 * 1024;

/** Where a run's pictures are saved in its workspace. */
export const IMAGES_DIR = "kado-images";

/**
 * Who may generate images in an organization, besides the Designer role,
 * and how much. Roles are named; cards by a label on the issue. Off for
 * everything else until an operator sets it.
 */
const imageSettingsObject = z.object({
  /** Roles, by name, that may generate images. */
  roles: z.array(z.string().min(1)).max(20).optional(),
  /** Issue labels whose cards may, whatever their role. */
  labels: z.array(z.string().min(1)).max(20).optional(),
  /** Images one run may generate. */
  maxPerRun: z.number().int().min(0).max(MAX_IMAGES_PER_RUN).optional(),
  /** Bytes of images one run may generate. */
  maxBytesPerRun: z
    .number()
    .int()
    .min(0)
    .max(MAX_IMAGE_BYTES_PER_RUN)
    .optional(),
});
export const ImageSettings = imageSettingsObject.strict();
/** ImageSettings as read back from storage: unknown keys are stripped. */
export const StoredImageSettings = imageSettingsObject.strip();
export type ImageSettings = z.infer<typeof ImageSettings>;

const matchesRoleSetting = (
  settings: ImageSettings | undefined,
  role: string | undefined,
): boolean =>
  Boolean(role && settings?.roles?.some((r) => r.toLowerCase() === role));

const matchesLabelSetting = (
  settings: ImageSettings | undefined,
  labels: ReadonlyArray<string> | undefined,
): boolean => {
  const labelSet = new Set((labels ?? []).map((l) => l.toLowerCase()));

  return Boolean(settings?.labels?.some((l) => labelSet.has(l.toLowerCase())));
};

const defaultImageRole = (
  role: string | undefined,
  explicit: boolean | undefined,
): boolean =>
  explicit === true || (role === DESIGNER_ROLE && explicit !== false);

/** Whether a run's role or card is allowed to generate images. */
export const mayGenerateImages = (
  settings: ImageSettings | undefined,
  run: {
    readonly role?: string;
    readonly roleDefinition?: Pick<RoleDefinition, "canGenerateImages">;
    readonly labels?: ReadonlyArray<string>;
  },
): boolean => {
  const role = run.role?.toLowerCase();

  return (
    defaultImageRole(role, run.roleDefinition?.canGenerateImages) ||
    matchesRoleSetting(settings, role) ||
    matchesLabelSetting(settings, run.labels)
  );
};

/** What a run has generated so far, and what that cost. */
export interface ImageUse {
  readonly count: number;
  readonly bytes: number;
  readonly costUsd: number;
}
