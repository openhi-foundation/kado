import {
  MAX_FIGMA_FRAME_SIDE,
  MAX_FIGMA_FRAMES_PER_CALL,
  type FigmaWriteMethod,
  type FigmaWriteScope,
} from "@kado/protocol";
import { z } from "zod";
import type { ArtifactStore } from "./artifacts";
import { FigmaError, type Figma } from "./figma";

/**
 * Writing to Figma with an org's Connection token. Figma's REST API can't
 * create or change design content, so a write goes through Figma's MCP
 * server when the account's tools include write ones, and otherwise through
 * a plugin job, queued for Kado's Figma plugin to run inside the file. The
 * token stays here: workers only ever hear what was made.
 */

/** Figma's remote MCP server. */
export const FIGMA_MCP_URL = "https://mcp.figma.com/mcp";

/** One frame to make: its size and what's in it. */
export interface FrameSpec {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  /** Markup to lay out as the frame. */
  readonly html?: string;
  /** A picture to place in it, as a link or the bytes. */
  readonly image?: { readonly bytes: Buffer; readonly type: string };
}

export interface WriteRequest {
  /** The Kado org writing; plugin jobs are kept under it. */
  readonly org: string;
  readonly fileKey: string;
  /** The page the frames go on; made when the file has none by that name. Not needed to update. */
  readonly page?: string;
  readonly frames: ReadonlyArray<FrameSpec>;
  /** Change the frame with this id instead of adding. Edit scope only. */
  readonly update?: string;
}

export interface WrittenFrame {
  readonly name: string;
  readonly nodeId?: string;
  readonly url: string;
}

export interface WriteResult {
  /** `done` when Figma has them; `queued` when a plugin run is to make them. */
  readonly status: "done" | "queued";
  readonly method: Exclude<FigmaWriteMethod, "none">;
  readonly page?: string;
  readonly frames: ReadonlyArray<WrittenFrame>;
  readonly note?: string;
}

/** What an account can do: how it writes, and why not when it can't. */
export interface WriteSupport {
  readonly method: FigmaWriteMethod;
  /** The MCP tools it found, by use. */
  readonly tools?: { readonly create?: string; readonly update?: string };
  readonly reason: string;
}

/** A link to a frame, or to the file when the node isn't known. */
export const frameUrl = (fileKey: string, nodeId?: string): string =>
  `https://www.figma.com/design/${fileKey}${nodeId ? `?node-id=${nodeId.replace(/:/g, "-")}` : ""}`;

/** One MCP tool as the server lists it. */
const McpTool = z.object({
  name: z.string(),
  annotations: z.object({ readOnlyHint: z.boolean().optional() }).optional(),
});
type McpTool = z.infer<typeof McpTool>;

/** A JSON-RPC answer from the MCP server; its result is checked by the caller's schema. */
const RpcReply = z.object({
  id: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string() }).nullish(),
});

/** What `tools/list` answers, as far as Kado reads it. */
const ToolList = z.object({ tools: z.array(McpTool).optional() });

/** Project files Figma returned, limited to the field used for scope. */
const ProjectFiles = z.looseObject({
  files: z.array(z.looseObject({ key: z.string() })),
});

/** File pages Figma returned, limited to the fields used for name collisions. */
const FilePages = z.looseObject({
  document: z.looseObject({
    children: z.array(z.looseObject({ name: z.string() })),
  }),
});

/** What `tools/call` answers for a frame write, as far as Kado reads it. */
const ToolResult = z.object({
  isError: z.boolean().optional(),
  content: z
    .array(z.object({ type: z.string(), text: z.string().optional() }))
    .nullish(),
  structuredContent: z
    .object({
      nodes: z
        .array(
          z.object({ id: z.string().optional(), name: z.string().optional() }),
        )
        .nullish(),
    })
    .nullish(),
});

/** A minimal MCP client over Streamable HTTP: just what a write needs. */
class McpSession {
  public static async open(
    url: string,
    token: string,
    fetcher: typeof fetch,
  ): Promise<McpSession> {
    const session = new McpSession(url, token, fetcher);
    await session.call(z.unknown(), "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "kado", version: "1" },
    });
    await session.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return session;
  }

  private id?: string;
  private next = 1;

  private constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly fetcher: typeof fetch,
  ) {}

  private async send(body: Record<string, unknown>): Promise<Response> {
    const response = await this.fetcher(this.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(this.id ? { "mcp-session-id": this.id } : {}),
      },
      body: JSON.stringify(body),
    });
    this.id ??= response.headers.get("mcp-session-id") ?? undefined;
    if (!response.ok) {
      throw new FigmaError(
        response.status,
        (await response.text()).slice(0, 300),
      );
    }
    return response;
  }

  public async call<S extends z.ZodType>(
    schema: S,
    method: string,
    params: Record<string, unknown>,
  ): Promise<z.output<S>> {
    const id = this.next++;
    const response = await this.send({ jsonrpc: "2.0", id, method, params });
    const text = await response.text();
    // The server answers with JSON, or with an event stream carrying it.
    const payloads = response.headers
      .get("content-type")
      ?.includes("text/event-stream")
      ? text
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
      : [text];
    for (const payload of payloads) {
      let message: z.infer<typeof RpcReply>;
      try {
        message = RpcReply.parse(JSON.parse(payload));
      } catch {
        continue;
      }
      if (message.id !== id) continue;
      if (message.error) throw new FigmaError(400, message.error.message);
      return schema.parse(message.result);
    }
    throw new FigmaError(502, `no answer to ${method} from Figma's MCP server`);
  }
}

/** The MCP tools that add design content, and those that change it. */
const CREATE_TOOL = /^(create|generate|add|write)_/;
const UPDATE_TOOL = /^(update|edit|modify)_/;

/** Which of a server's tools write, by use. */
export const writeToolsOf = (
  tools: ReadonlyArray<McpTool>,
): { create?: string; update?: string } => {
  const writes = tools.filter((t) => t.annotations?.readOnlyHint !== true);
  return {
    create: writes.find((t) => CREATE_TOOL.test(t.name))?.name,
    update: writes.find((t) => UPDATE_TOOL.test(t.name))?.name,
  };
};

export class FigmaWrites {
  public constructor(
    private readonly figma: Figma,
    /** Where plugin jobs wait for Kado's plugin; without it, no plugin path. */
    private readonly jobs?: ArtifactStore,
    private readonly fetcher: typeof fetch = fetch,
    private readonly mcpUrl = FIGMA_MCP_URL,
    private readonly random: () => string = () =>
      Math.random().toString(36).slice(2, 10),
  ) {}

  /**
   * How this token's account can write: MCP when the server accepts it and
   * lists write tools, the plugin when it doesn't but jobs can be queued,
   * and none, with the reason, otherwise.
   */
  public async support(token: string): Promise<WriteSupport> {
    let why: string;
    try {
      const session = await McpSession.open(this.mcpUrl, token, this.fetcher);
      const { tools } = await session.call(ToolList, "tools/list", {});
      const found = writeToolsOf(tools ?? []);
      if (found.create) {
        return {
          method: "mcp",
          tools: found,
          reason: `Figma's MCP server lists ${found.create}${found.update ? ` and ${found.update}` : ""}`,
        };
      }
      why = "Figma's MCP server lists no tools that make design content";
    } catch (error) {
      why = `Figma's MCP server refused: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (this.jobs) {
      return {
        method: "plugin",
        reason: `${why}, so frames are queued for Kado's Figma plugin`,
      };
    }
    return {
      method: "none",
      reason: `${why}, and this installation has no plugin queue`,
    };
  }

  /** Whether a file is one the scope names, or is in a project it names. */
  public async inScope(
    token: string,
    scope: FigmaWriteScope,
    fileKey: string,
  ): Promise<boolean> {
    if (scope.files.includes(fileKey)) return true;
    for (const project of scope.projects) {
      const listing = await this.figma
        .get(token, `/v1/projects/${project}/files`, ProjectFiles)
        .catch(() => undefined);
      if (listing?.files.some((f) => f.key === fileKey)) return true;
    }
    return false;
  }

  /** A page name the file doesn't use yet, so a write adds and never merges. */
  private async freshPage(
    token: string,
    fileKey: string,
    wanted: string,
  ): Promise<string> {
    const file = await this.figma
      .get(token, `/v1/files/${fileKey}?depth=1`, FilePages)
      .catch((error: unknown) => {
        // Never guess: a name taken by people's page would be written onto.
        // Keep Figma's own 4xx so it's a refusal; anything else is a 502.
        throw new FigmaError(
          error instanceof FigmaError && error.status < 500
            ? error.status
            : 502,
          `couldn't list the file's pages to pick a free page name: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      });
    const taken = new Set(
      file.document.children.map((p) => p.name.toLowerCase()),
    );
    let name = wanted;
    for (let n = 2; taken.has(name.toLowerCase()); n++) {
      name = `${wanted} (${n})`;
    }
    return name;
  }

  /** Make frames, or change one, by the method the account supports. */
  public async write(
    token: string,
    support: WriteSupport,
    request: WriteRequest,
  ): Promise<WriteResult> {
    if (support.method === "none") throw new FigmaError(400, support.reason);
    if (
      !request.frames.length ||
      request.frames.length > MAX_FIGMA_FRAMES_PER_CALL
    ) {
      throw new FigmaError(
        400,
        `make 1 to ${MAX_FIGMA_FRAMES_PER_CALL} frames per call`,
      );
    }
    for (const f of request.frames) {
      if (
        !(f.width > 0 && f.width <= MAX_FIGMA_FRAME_SIDE) ||
        !(f.height > 0 && f.height <= MAX_FIGMA_FRAME_SIDE)
      ) {
        throw new FigmaError(
          400,
          `${f.name}: each side is up to ${MAX_FIGMA_FRAME_SIDE}`,
        );
      }
    }
    const page = request.update
      ? request.page
      : await this.freshPage(token, request.fileKey, request.page ?? "Kado");
    if (support.method === "plugin") return this.queue(request, page);

    const tool = request.update ? support.tools?.update : support.tools?.create;
    if (!tool) {
      throw new FigmaError(
        400,
        `Figma's MCP server has no tool to ${request.update ? "change" : "add"} frames`,
      );
    }
    const session = await McpSession.open(this.mcpUrl, token, this.fetcher);
    const out = await session.call(ToolResult, "tools/call", {
      name: tool,
      arguments: {
        fileKey: request.fileKey,
        ...(page ? { pageName: page } : {}),
        ...(request.update ? { nodeId: request.update } : {}),
        frames: request.frames.map((f) => ({
          name: f.name,
          width: f.width,
          height: f.height,
          ...(f.html ? { html: f.html } : {}),
          ...(f.image
            ? {
                imageBase64: f.image.bytes.toString("base64"),
                imageType: f.image.type,
              }
            : {}),
        })),
      },
    });
    const text = (out.content ?? [])
      .map((c) => c.text ?? "")
      .join("\n")
      .slice(0, 300);
    if (out.isError) throw new FigmaError(400, text || `${tool} failed`);
    const nodes = out.structuredContent?.nodes ?? [];
    return {
      status: "done",
      method: "mcp",
      ...(page ? { page } : {}),
      frames: request.frames.map((f, i) => {
        const nodeId = nodes[i]?.id;
        return {
          name: f.name,
          ...(nodeId ? { nodeId } : {}),
          url: frameUrl(request.fileKey, nodeId),
        };
      }),
      ...(nodes.length < request.frames.length
        ? { note: "Figma didn't say where each frame is; link the file" }
        : {}),
    };
  }

  /** A plugin job: the frames to make, kept for Kado's plugin to run. */
  private async queue(
    request: WriteRequest,
    page: string | undefined,
  ): Promise<WriteResult> {
    const id = this.random();
    const ref = await this.jobs!.put(
      `figma/jobs/${request.org}/${request.fileKey}/${id}.json`,
      Buffer.from(
        JSON.stringify({
          fileKey: request.fileKey,
          ...(page ? { page } : {}),
          ...(request.update ? { update: request.update } : {}),
          frames: request.frames.map((f) => ({
            name: f.name,
            width: f.width,
            height: f.height,
            ...(f.html ? { html: f.html } : {}),
            ...(f.image
              ? {
                  imageBase64: f.image.bytes.toString("base64"),
                  imageType: f.image.type,
                }
              : {}),
          })),
        }),
      ),
    );
    return {
      status: "queued",
      method: "plugin",
      ...(page ? { page } : {}),
      frames: request.frames.map((f) => ({
        name: f.name,
        url: frameUrl(request.fileKey),
      })),
      note: `This account can't write over MCP, so the frames are queued (${ref}) for Kado's Figma plugin and aren't in the file until it runs. Say so, and don't claim they exist.`,
    };
  }
}
