import type { DiagramDef, ModelNode, SwimlaneDef } from "@graphlabshq/gfl";
import {
  findUnknownGflKeys,
  formatUnknownGflKeys,
  parseGfl,
} from "@graphlabshq/gfl";
import { GflSwimlane, GflWorkflow } from "@kado/protocol";
import { z } from "zod";
import { useGflReader } from "./gfl";

/**
 * Reads GFL text into the stored workflow object via `@graphlabshq/gfl` and
 * installs itself as the build's GFL reader.
 */

const RawSwimlaneObject = z.record(z.string(), z.json());

const decodeSwimlaneEntry = (
  entry: readonly [string, z.output<typeof RawSwimlaneObject>[string]],
): GflSwimlane => {
  const [name, body] = entry;
  const details = RawSwimlaneObject.safeParse(body);

  return GflSwimlane.parse(
    details.success ? { ...details.data, name } : { name },
  );
};

/** The parser keeps a swimlane as a name, `{ name: { contact } }` or `{ name, ... }`. */
const swimlane = (raw: string | SwimlaneDef): GflSwimlane => {
  const parsedString = z.string().safeParse(raw);

  if (parsedString.success) {
    return { name: parsedString.data };
  }

  const parsedNamed = GflSwimlane.safeParse(raw);

  if (parsedNamed.success) {
    return parsedNamed.data;
  }

  const parsedObject = RawSwimlaneObject.safeParse(raw);

  const firstEntry = parsedObject.success
    ? Object.entries(parsedObject.data)[0]
    : undefined;

  if (firstEntry) {
    return decodeSwimlaneEntry(firstEntry);
  }

  throw new Error("a swimlane has no name");
};

/** `@graphlabshq/gfl@0.1.0` emits `node.lane`; normalize to Kado's `swimlane` contract. */
const normalizeNode = (node: ModelNode) => {
  const { lane, ...rest } = node;

  if (lane === undefined || "swimlane" in rest) {
    return rest;
  }

  return { ...rest, swimlane: lane };
};

export const readGflText = (text: string): GflWorkflow => {
  const parsed = parseGfl(text);
  const diagrams = parsed.diagrams ?? [];
  if (diagrams.length !== 1) {
    throw new Error(
      `a workflow version is one diagram; the text has ${diagrams.length}`,
    );
  }
  const unknown = findUnknownGflKeys(parsed);
  if (unknown.length > 0) {
    throw new Error(formatUnknownGflKeys(unknown).join("; "));
  }
  const d: DiagramDef = diagrams[0];
  const raw: Record<string, unknown> = {
    type: d.type,
    key: d.key,
    model: (d.model ?? []).map(normalizeNode),
  };
  if (d.title) raw.title = d.title;
  if (d.description) raw.description = d.description;
  if (d.swimlanes) raw.swimlanes = d.swimlanes.map(swimlane);
  if (d.inputs) raw.inputs = d.inputs;
  if (d.outputs) raw.outputs = d.outputs;
  if (d.variables) raw.variables = d.variables;
  if (d.requires) raw.requires = d.requires;
  if (d.ensures) raw.ensures = d.ensures;
  if (d.properties) raw.properties = d.properties;
  const read = GflWorkflow.safeParse(raw);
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
