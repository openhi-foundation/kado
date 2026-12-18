import {
  MAX_FIGMA_FRAME_SIDE,
  MAX_FIGMA_FRAMES_PER_CALL,
  mayWriteFigma,
} from "@kado/protocol";
import type { ArtifactStore } from "../artifacts";
import type { Coordinator } from "../coordinator";
import { FigmaError, figmaLinks, type Figma } from "../figma";
import type { FigmaWrites, FrameSpec } from "../figma-write";
import { textValue } from "../text";
import { Refused, type Tool } from "./assistant";

const MAX_HTML_CHARS = 100_000;

/**
 * Writing the Designer's frames to the org's Figma file, made by the
 * coordinator with the org's Figma Connection: the worker never holds the
 * token. Only the Designer role, only where the Connection's scope allows,
 * and an org without a Connection (or with a read-only one) is refused with
 * a reason the Designer is told to say in its output.
 */
export const figmaWriteTools = (deps: {
  readonly figma: Figma;
  readonly writes: FigmaWrites;
  readonly artifacts: ArtifactStore;
  readonly coordinator: Pick<Coordinator, "getAssignment" | "kadoOrgFor"> & {
    readonly kadoOrgs: Pick<
      Coordinator["kadoOrgs"],
      "connections" | "addFigmaFrames"
    >;
  };
}): Array<Tool> => {
  const { figma, writes, artifacts, coordinator } = deps;
  return [
    {
      spec: {
        name: "figma_write",
        description: `Put the picked design into the organization's Figma file as frames designers can keep editing, then link them on the issue and PR. Only for the Designer role, and only in the files or projects an owner allowed on the organization's Figma Connection. action "check" says whether this organization's Figma can be written to and how; do it first. "create" adds frames on a new page (existing pages and frames are never touched); "update" changes a frame node you made earlier, only where the organization turned edits on, and never a frame a person made. Each frame has a name, width, height, and its content as html or an imageRef (the ref the image tool gave for this run's own picture). At most ${MAX_FIGMA_FRAMES_PER_CALL} frames per call, sides up to ${MAX_FIGMA_FRAME_SIDE}. If the answer says the organization's Figma can't be written to, or only queued the frames, say that plainly in your final output and carry on building in code from the design you have.`,
        inputSchema: {
          type: "object",
          properties: {
            action: { type: "string", description: "check, create or update" },
            file: {
              type: "string",
              description: "a figma.com link to the file to write to",
            },
            page: {
              type: "string",
              description: "name of the new page, such as the card's title",
            },
            node: {
              type: "string",
              description: "for update: the frame's node id, such as 12:34",
            },
            frames: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  width: { type: "number" },
                  height: { type: "number" },
                  html: { type: "string" },
                  imageRef: { type: "string" },
                },
                required: ["name", "width", "height"],
              },
            },
          },
          required: ["action"],
        },
      },
      run: async (input, c) => {
        if (!c.assignmentId) {
          throw new Refused("Figma is written to from a run");
        }
        const assignment = await coordinator.getAssignment(c.assignmentId);
        if (!assignment) throw new Refused("that run is gone");
        const role = assignment.role?.name;
        if (!mayWriteFigma(role)) {
          throw new Refused(
            `${role ? `the ${role} role` : "this run"} can't write to Figma; only the Designer role can`,
          );
        }
        const owner = assignment.repository.split("/")[0].toLowerCase();
        const kadoOrg = await coordinator.kadoOrgFor({ githubOwner: owner });
        // An unclaimed GitHub organization is an org of one whose id is its
        // login; a real Kado org may have that id, so it never reads one.
        if (!kadoOrg.seeded) {
          throw new Refused(
            `${owner} isn't set up as a Kado org, so it has no Figma Connection to write with. An owner sets one up with \`kado org figma <org>\`. Say in your output that the design wasn't put in Figma, and build in code from what you have.`,
          );
        }
        const connection = (await coordinator.kadoOrgs.connections(kadoOrg.id))
          .filter((x) => x.provider === "figma" && x.status === "active")
          .find((x) => x.hasSecret !== false);
        const token = connection
          ? await figma.tokenOfOrg(kadoOrg.id)
          : undefined;
        if (!connection || !token) {
          throw new Refused(
            `${kadoOrg.id} has no Figma Connection, so there is nowhere to write. An owner adds one with \`kado org figma ${kadoOrg.id}\`. Say in your output that the design wasn't put in Figma, and build in code from what you have.`,
          );
        }
        const scope = connection.figmaWrite;
        if (!scope) {
          throw new Refused(
            `${kadoOrg.id}'s Figma Connection only reads; no file or project is allowed for writing. An owner allows one with \`kado org figma-write ${kadoOrg.id} --file <key>\` or a Slack proposal. Say so in your output.`,
          );
        }

        const support = await writes.support(token);
        const action = textValue.parse(input.action ?? "");
        if (action === "check") {
          return {
            canWrite: support.method !== "none",
            method: support.method,
            reason: support.reason,
            mayEdit: scope.mode === "edit",
            allowed: { files: scope.files, projects: scope.projects },
          };
        }
        if (action !== "create" && action !== "update") {
          throw new Refused("action is check, create or update");
        }
        if (support.method === "none") {
          throw new Refused(
            `${kadoOrg.id}'s Figma can't be written to: ${support.reason}. Say so in your output; reading still works.`,
          );
        }
        if (action === "update" && scope.mode !== "edit") {
          throw new Refused(
            `${kadoOrg.id} only lets Kado add new pages and frames; editing is off. Use create.`,
          );
        }
        const file = textValue.parse(input.file ?? "");
        const [link] = figmaLinks(file);
        if (!link) {
          throw new Refused(`${file} isn't a figma.com file link`);
        }
        if (!(await writes.inScope(token, scope, link.fileKey))) {
          throw new Refused(
            `that file isn't one ${kadoOrg.id} allowed Kado to write to`,
          );
        }
        const node =
          action === "update"
            ? textValue
                .parse(input.node ?? link.nodeId ?? "")
                .replace(/-/g, ":")
            : undefined;
        if (action === "update" && !node) {
          throw new Refused("update needs node: the frame's id");
        }
        if (
          node &&
          !connection.figmaFrames?.includes(`${link.fileKey}:${node}`)
        ) {
          throw new Refused(
            `${node} isn't a frame Kado made in that file; Kado only edits its own frames, never ones people made. Use create to add a new page.`,
          );
        }
        const page = textValue.parse(input.page ?? "").trim();
        if (action === "create" && !page) {
          throw new Refused("name the page the frames go on");
        }

        const raw = Array.isArray(input.frames) ? input.frames : [];
        const frames: Array<FrameSpec> = [];
        for (const f of raw as Array<Record<string, unknown>>) {
          const name = textValue.parse(f.name ?? "").trim();
          const html = f.html ? textValue.parse(f.html) : undefined;
          if (!name) throw new Refused("each frame needs a name");
          if (html && html.length > MAX_HTML_CHARS) {
            throw new Refused(
              `${name}: html is over ${MAX_HTML_CHARS} characters`,
            );
          }
          let image: FrameSpec["image"];
          if (f.imageRef) {
            const ref = textValue.parse(f.imageRef);
            // Only the run's own pictures, as the image tool kept them.
            if (!ref.includes(`images/${assignment.assignmentId}/`)) {
              throw new Refused(
                `${name}: imageRef isn't one of this run's pictures`,
              );
            }
            const bytes = await artifacts.get(ref).catch(() => undefined);
            if (!bytes) throw new Refused(`${name}: imageRef isn't readable`);
            image = {
              bytes,
              type: ref.endsWith(".png") ? "image/png" : "image/jpeg",
            };
          }
          if (!html && !image) {
            throw new Refused(`${name} needs html or an imageRef`);
          }
          frames.push({
            name,
            width: Number(f.width),
            height: Number(f.height),
            ...(html ? { html } : {}),
            ...(image ? { image } : {}),
          });
        }

        try {
          const result = await writes.write(token, support, {
            org: kadoOrg.id,
            fileKey: link.fileKey,
            ...(page ? { page } : {}),
            frames,
            ...(node ? { update: node } : {}),
          });
          // Kept so a later edit can be limited to frames Kado made.
          const made = result.frames.flatMap((f) =>
            f.nodeId ? [`${link.fileKey}:${f.nodeId}`] : [],
          );
          if (!node && made.length) {
            await coordinator.kadoOrgs.addFigmaFrames(
              kadoOrg.id,
              connection.accountId,
              made,
            );
          }
          return {
            ...result,
            next:
              result.status === "done"
                ? "Link these frames in your comment on the issue and in the PR description, and keep building in code from them."
                : "Say in your output that the frames are queued, not in the file yet.",
          };
        } catch (error) {
          if (error instanceof FigmaError && error.status < 500) {
            throw new Refused(
              `Figma answered ${error.status}: ${error.message}`,
            );
          }
          throw error;
        }
      },
    },
  ];
};
