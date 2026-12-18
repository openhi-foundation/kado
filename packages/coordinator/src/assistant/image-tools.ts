import { randomBytes } from "node:crypto";
import {
  DEFAULT_IMAGE_BYTES_PER_RUN,
  DEFAULT_IMAGES_PER_RUN,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_CALL,
  MAX_SOURCE_IMAGE_BYTES,
  mayGenerateImages,
} from "@kado/protocol";
import type { ArtifactStore } from "../artifacts";
import type { Coordinator } from "../coordinator";
import { MAX_PROMPT_CHARS, type ImageModel } from "../images";
import { imageType, type ScreenshotHost } from "../screenshots";
import { textValue } from "../text";
import { Refused, type Tool } from "./assistant";

/** The most picture bytes one call hands back inline, under the API's size limit. */
const INLINE_BYTES = 4 * 1024 * 1024;

const SIZES = {
  square: { width: 1024, height: 1024 },
  landscape: { width: 1280, height: 720 },
  portrait: { width: 720, height: 1280 },
} as const;

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

const slugOf = (prompt: string) =>
  prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "image";

/**
 * Text to image for a run, made by the coordinator with an image model in
 * Kado's own account: the worker holds no credential and reaches no new
 * host. Pictures come back to the worker through this call, to be saved in
 * its workspace; the coordinator also keeps them as the run's artifacts
 * and, where there's a host, gives each a link for the issue or PR.
 */
export const imageTools = (deps: {
  readonly model: ImageModel;
  readonly artifacts: ArtifactStore;
  readonly coordinator: Pick<
    Coordinator,
    | "getAssignment"
    | "currentLabels"
    | "getOrgSettings"
    | "chargeImages"
    | "budgetReached"
  >;
  readonly host?: ScreenshotHost;
  readonly random?: () => string;
}): Array<Tool> => {
  const { model, artifacts, coordinator } = deps;
  return [
    {
      spec: {
        name: "image",
        description: `Make a picture from a text prompt, or vary or edit one already in the workspace. Only for roles and cards that are allowed it (the Designer role is). The pictures are saved in the workspace's kado-images/ folder, with a link to each that works in an issue or PR comment (![alt](link)). Each costs about $${model.costPerImageUsd.toFixed(2)} against the organization's monthly budget, and a run has a count and size cap. mode "generate" (default) makes new pictures; "variation" makes ones like the picture at source; "edit" changes the part of source that edit describes, as the prompt says.`,
        inputSchema: {
          type: "object",
          properties: {
            prompt: {
              type: "string",
              description: `what the picture shows, in words (at most ${MAX_PROMPT_CHARS} characters)`,
            },
            mode: {
              type: "string",
              description: "generate, variation or edit",
            },
            count: {
              type: "number",
              description: `how many, 1 to ${MAX_IMAGES_PER_CALL}`,
            },
            size: {
              type: "string",
              description: "square (default), landscape or portrait",
            },
            source: {
              type: "string",
              description:
                "a PNG or JPEG in the workspace, for variation or edit",
            },
            edit: {
              type: "string",
              description:
                'for edit: the part of source to change, in words, such as "the sky"',
            },
          },
          required: ["prompt"],
        },
      },
      run: async (input, c) => {
        if (!c.assignmentId) {
          throw new Refused("images are made in a run's workspace");
        }
        const assignment = await coordinator.getAssignment(c.assignmentId);
        if (!assignment) throw new Refused("that run is gone");
        const owner = assignment.repository.split("/")[0].toLowerCase();
        const settings = (await coordinator.getOrgSettings(owner)).images;
        const role = assignment.role?.name;
        if (
          !mayGenerateImages(settings, {
            role,
            labels: (await coordinator.currentLabels(assignment.source))
              .split(",")
              .map((l) => l.trim())
              .filter(Boolean),
          })
        ) {
          throw new Refused(
            `${role ? `the ${role} role` : "this run"} can't generate images; it's on for the Designer role and for the roles or labels an organization's settings allow`,
          );
        }

        const prompt = textValue.parse(input.prompt ?? "").trim();
        if (!prompt) throw new Refused("say what the picture shows");
        if (prompt.length > MAX_PROMPT_CHARS) {
          throw new Refused(
            `the prompt is ${prompt.length} characters; at most ${MAX_PROMPT_CHARS}`,
          );
        }
        const mode = textValue.parse(input.mode ?? "generate");
        if (!["generate", "variation", "edit"].includes(mode)) {
          throw new Refused("mode is generate, variation or edit");
        }
        const size = textValue.parse(input.size ?? "square");
        if (!(size in SIZES)) {
          throw new Refused("size is square, landscape or portrait");
        }
        const count = Math.floor(Number(input.count ?? 1));
        if (!(count >= 1 && count <= MAX_IMAGES_PER_CALL)) {
          throw new Refused(`count is 1 to ${MAX_IMAGES_PER_CALL}`);
        }
        let source: Buffer | undefined;
        if (mode !== "generate") {
          const data = textValue.parse(input.sourceBase64 ?? "");
          if (!data) {
            throw new Refused(
              `${mode} needs source: a PNG or JPEG in the workspace`,
            );
          }
          source = Buffer.from(data, "base64");
          const type = imageType(source);
          if (type !== "image/png" && type !== "image/jpeg") {
            throw new Refused("source must be a PNG or JPEG");
          }
          if (source.length > MAX_SOURCE_IMAGE_BYTES) {
            throw new Refused(
              `source is over ${MAX_SOURCE_IMAGE_BYTES / 1024 / 1024} MB`,
            );
          }
          if (mode === "edit" && !textValue.parse(input.edit ?? "").trim()) {
            throw new Refused("edit says which part of source to change");
          }
        }

        // The run's caps, and the organization's budget, before anything is spent.
        const caps = {
          count: settings?.maxPerRun ?? DEFAULT_IMAGES_PER_RUN,
          bytes: settings?.maxBytesPerRun ?? DEFAULT_IMAGE_BYTES_PER_RUN,
        };
        const used = {
          count: assignment.imageCount ?? 0,
          bytes: assignment.imageBytes ?? 0,
        };
        if (used.count + count > caps.count) {
          throw new Refused(
            `this run has made ${used.count} of its ${caps.count} images; ${count} more would pass the cap`,
          );
        }
        if (used.bytes >= caps.bytes) {
          throw new Refused(
            `this run's images already come to its ${Math.round(caps.bytes / 1024 / 1024)} MB cap`,
          );
        }
        const spend = await coordinator.budgetReached(owner);
        if (spend) {
          throw new Refused(
            `${spend.name ?? spend.org} has used its $${spend.capUsd} budget for ${spend.month}, so no more images until it's raised or the month turns`,
          );
        }

        // Charged for what's asked, before the model is called, at the bigger
        // size's price; refused if another call got in first.
        const each =
          size === "square"
            ? model.costPerImageUsd
            : Math.max(model.costPerImageUsd, model.costPerLargeImageUsd ?? 0);
        const costUsd = Math.round(count * each * 10_000) / 10_000;
        const reserved = await coordinator.chargeImages(
          assignment,
          { count, bytes: 0, costUsd },
          caps,
        );
        if (!reserved) {
          throw new Refused("this run's image cap was reached by another call");
        }

        // Gives back what a call reserved but the model didn't make, so a
        // refused or short call doesn't eat the run's cap.
        const refund = (unmade: number) =>
          unmade > 0
            ? coordinator.chargeImages(
                assignment,
                {
                  count: -unmade,
                  bytes: 0,
                  costUsd: -Math.round(unmade * each * 10_000) / 10_000,
                },
                {
                  count: Number.MAX_SAFE_INTEGER,
                  bytes: Number.MAX_SAFE_INTEGER,
                },
              )
            : undefined;
        let made: Array<Buffer>;
        try {
          made = await model.generate({
            prompt,
            count,
            ...SIZES[size as keyof typeof SIZES],
            ...(source
              ? {
                  source: {
                    bytes: source,
                    ...(mode === "edit"
                      ? { edit: String(input.edit).trim().slice(0, 200) }
                      : {}),
                  },
                }
              : {}),
          });
        } catch (error) {
          await refund(count);
          throw new Refused(
            `the image model answered: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        await refund(count - made.length);
        if (!made.length) throw new Refused("the image model made nothing");

        const kept = made
          .map((bytes) => ({ bytes, type: imageType(bytes) }))
          .filter(
            (m): m is { bytes: Buffer; type: string } =>
              Boolean(m.type) && m.bytes.length <= MAX_IMAGE_BYTES,
          );
        await coordinator.chargeImages(
          assignment,
          {
            count: 0,
            bytes: made.reduce((n, b) => n + b.length, 0),
            costUsd: 0,
          },
          { count: Number.MAX_SAFE_INTEGER, bytes: Number.MAX_SAFE_INTEGER },
        );
        if (!kept.length) {
          throw new Refused(
            `the pictures came out over ${MAX_IMAGE_BYTES / 1024 / 1024} MB each; try a smaller size`,
          );
        }

        const folder = (
          deps.random ?? (() => randomBytes(16).toString("hex"))
        )();
        let inline = 0;
        const images = [];
        for (const [i, image] of kept.entries()) {
          const name = `${String(used.count + i + 1).padStart(2, "0")}-${slugOf(prompt)}.${EXTENSIONS[image.type]}`;
          const ref = await artifacts.put(
            `images/${assignment.assignmentId}/${name}`,
            image.bytes,
          );
          const url = deps.host
            ? await deps.host.publish(
                `qa/${folder}/${name}`,
                image.bytes,
                image.type,
              )
            : undefined;
          const send = inline + image.bytes.length <= INLINE_BYTES;
          if (send) inline += image.bytes.length;
          images.push({
            name,
            bytes: image.bytes.length,
            ref,
            ...(url ? { url } : {}),
            ...(send ? { data: image.bytes.toString("base64") } : {}),
          });
        }
        return {
          images,
          costUsd: Math.round(made.length * each * 10_000) / 10_000,
          used: {
            images: used.count + made.length,
            of: caps.count,
          },
          saveTo: "kado-images",
          ...(images.some((i) => !i.data)
            ? {
                note: "some pictures were too much to send at once; they're kept and linked, not saved in the workspace",
              }
            : {}),
        };
      },
    },
  ];
};
