import { parseGfl, type DiagramDef } from "@graphlabshq/gfl";
import { GflWorkflow, type GflSwimlane } from "@kado/protocol";
import { useGflReader } from "./gfl";

/**
 * Reads GFL text into the stored workflow object via `@graphlabshq/gfl` and
 * installs itself as the build's GFL reader.
 */

/** The parser keeps a lane as a name, `{ name: { contact } }` or `{ name, ... }`. */
const lane = (raw: unknown): GflSwimlane => {
  if (typeof raw === "string") return { name: raw };
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    if (typeof o.name === "string") return o as GflSwimlane;
    const [name, body] = Object.entries(o)[0] ?? [];
    if (name) {
      return {
        ...(body && typeof body === "object" ? body : {}),
        name,
      } as GflSwimlane;
    }
  }
  throw new Error("a swimlane has no name");
};

export const readGflText = (text: string): GflWorkflow => {
  const diagrams = parseGfl(text).diagrams ?? [];
  if (diagrams.length !== 1) {
    throw new Error(
      `a workflow version is one diagram; the text has ${diagrams.length}`,
    );
  }
  const d: DiagramDef = diagrams[0];
  const read = GflWorkflow.safeParse({
    type: d.type,
    key: d.key,
    ...(d.title ? { title: d.title } : {}),
    ...(d.description ? { description: d.description } : {}),
    ...(d.swimlanes ? { swimlanes: (d.swimlanes as unknown[]).map(lane) } : {}),
    ...(d.inputs ? { inputs: d.inputs } : {}),
    ...(d.outputs ? { outputs: d.outputs } : {}),
    ...(d.variables ? { variables: d.variables } : {}),
    model: d.model ?? [],
  });
  if (!read.success) {
    throw new Error(
      read.error.issues
        .map((i) => `${i.path.join(".") || "workflow"}: ${i.message}`)
        .join("; "),
    );
  }
  return read.data;
};

/** Make this build read GFL text. */
export const installGfl = (): void => useGflReader(readGflText);
