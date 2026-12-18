import { describe, expect, it } from "bun:test";
import type { AssistantContext, Tool } from "../src/assistant/assistant";
import type { ChatModel } from "../src/assistant/model";
import { Proposals } from "../src/assistant/proposals";
import {
  ACTING_GRACE_MS,
  MCP_ALLOWED_TOOLS,
  runTurn,
  TURN_LIMITS,
} from "../src/assistant/turn";

const context = {
  login: "alice",
  owners: ["acme"],
} as unknown as AssistantContext;
const sleep = (ms: number) =>
  new Promise((r) => {
    setTimeout(r, ms);
  });

const tool = (name: string, run: Tool["run"]): Tool => ({
  spec: { name, description: name, inputSchema: { type: "object" } },
  run,
});

/** A model that calls every named tool in one round, then answers. */
const calling = (
  names: Array<string>,
  input: Record<string, unknown> = {},
): ChatModel => {
  let n = 0;
  return {
    modelId: "test",
    converse: async () =>
      n++ === 0
        ? {
            message: {
              role: "assistant",
              content: names.map((name, i) => ({
                toolUse: { toolUseId: `t${i}`, name, input },
              })),
            },
            stopReason: "tool_use",
          }
        : {
            message: { role: "assistant", content: [{ text: "Done." }] },
            stopReason: "end_turn",
          },
  };
};

const turn = (
  model: ChatModel,
  tools: Array<Tool>,
  ms: number = TURN_LIMITS.ms,
) =>
  runTurn({
    model,
    system: "You are Kado.",
    messages: [{ role: "user", content: [{ text: "alice: file it" }] }],
    tools,
    context,
    limits: { ...TURN_LIMITS, ms },
  });

describe("a turn's time", () => {
  it("takes about one lookup's time for three", async () => {
    const lookups = ["board_fields", "repository_facts", "search_issues"];
    const starts: Array<number> = [];
    const ends: Array<number> = [];
    await turn(
      calling(lookups),
      lookups.map((n) =>
        tool(n, async () => {
          starts.push(Date.now());
          await sleep(100);
          ends.push(Date.now());
          return {};
        }),
      ),
    );
    // All three started before any finished: they overlapped.
    expect(starts).toHaveLength(3);
    expect(Math.max(...starts)).toBeLessThanOrEqual(Math.min(...ends));
  });

  it("answers with what's done when a lookup outlasts the turn", async () => {
    const outcome = await turn(
      calling(["board_fields"]),
      [tool("board_fields", () => new Promise(() => {}))],
      50,
    );
    expect(outcome).toMatchObject({ kind: "answered", stopped: "time" });
  });

  it("lets an issue being filed finish past the turn's time, so its card is placed", async () => {
    const outcome = await turn(
      calling(["create_issue"]),
      [
        tool("create_issue", async () => {
          await sleep(120);
          return {
            done: "Opened <https://github.com/acme/app/issues/9|acme/app#9> (Todo, Sprint 9).",
          };
        }),
      ],
      50,
    );
    expect(outcome).toMatchObject({
      kind: "answered",
      stopped: "time",
      acted: [
        {
          tool: "create_issue",
          what: ["https://github.com/acme/app/issues/9"],
        },
      ],
    });
  });

  it("reports an issue being filed that outlasts even the grace, as maybe done", async () => {
    const logged: Array<Record<string, unknown>> = [];
    const outcome = await runTurn({
      model: calling(["create_issue"]),
      system: "You are Kado.",
      messages: [{ role: "user", content: [{ text: "alice: file it" }] }],
      tools: [
        {
          spec: tool("create_issue", async () => ({})).spec,
          run: async (_input, ctx) => {
            ctx.progress?.("https://github.com/acme/app/issues/9");
            await sleep(ACTING_GRACE_MS + 200);
            return { done: "Opened." };
          },
        },
      ],
      context,
      limits: { ...TURN_LIMITS, ms: 20 },
      log: (line) => logged.push(line),
    });
    expect(outcome).toMatchObject({
      kind: "answered",
      stopped: "time",
      acted: [
        {
          tool: "create_issue",
          what: ["https://github.com/acme/app/issues/9"],
          maybe: true,
        },
      ],
    });
    expect(outcome.kind === "answered" && outcome.text).toContain(
      "may have gone through",
    );
    expect(logged).toContainEqual({
      msg: "kado.turn_tool_timed_out",
      tool: "create_issue",
      created: ["https://github.com/acme/app/issues/9"],
    });
  });

  it("sets the card's Status and Sprint when the turn's time is up right after the issue is created", async () => {
    const set: Array<string> = [];
    const github = {
      kadoLogin: "kado-bot",
      visibleOwner: () => undefined,
      requireRole: async () => undefined,
      requireOrgBoards: async () => undefined,
      resolveBoard: async (b: string) => b,
      openDuplicate: async () => undefined,
      project: async () => ({ id: "P1", selects: [], iterations: [] }),
      boardQuery: async () => "query",
      createIssue: async () => ({
        number: 42,
        node_id: "I_42",
        html_url: "https://github.com/acme/app/issues/42",
      }),
      addToBoard: async () => "item",
      // Slower than the turn's time, quicker than its grace.
      setColumn: async (
        _q: unknown,
        _p: unknown,
        _i: unknown,
        f: string,
        c: string,
      ) => {
        await sleep(120);
        set.push(`${f}=${c}`);
      },
      setSprint: async () => {
        await sleep(120);
        set.push("Sprint=Sprint 9");
        return "Sprint 9";
      },
      issueRequest: async () => ({}),
    };
    const proposals = new Proposals(
      { listBoards: async () => [] } as never,
      github as never,
      {} as never,
    );
    let said = "";
    const outcome = await runTurn({
      model: calling(["create_issue"], {
        repository: "acme/app",
        title: "Fix login",
        board: "acme/1",
        column: "Todo",
        sprint: "current",
      }),
      system: "You are Kado.",
      messages: [{ role: "user", content: [{ text: "alice: file it" }] }],
      tools: [
        tool("create_issue", async (input, c) => {
          const done = await proposals.act("issue", input, c);
          said = done;
          return { done };
        }),
      ],
      context: { ...context, login: "alice" } as AssistantContext,
      limits: { ...TURN_LIMITS, ms: 50 },
    });
    expect(set.sort()).toEqual(["Sprint=Sprint 9", "Status=Todo"]);
    expect(said).toBe(
      "Opened <https://github.com/acme/app/issues/42|acme/app#42> (Todo, Sprint 9).",
    );
    expect(outcome).toMatchObject({
      kind: "answered",
      stopped: "time",
      acted: [
        {
          tool: "create_issue",
          what: ["https://github.com/acme/app/issues/42"],
        },
      ],
    });
  });

  it("still returns the new card's link when the board's lookup fails", async () => {
    const github = {
      kadoLogin: "kado-bot",
      visibleOwner: () => undefined,
      requireRole: async () => undefined,
      requireOrgBoards: async () => undefined,
      resolveBoard: async (b: string) => b,
      openDuplicate: async () => undefined,
      project: async () => {
        throw new Error("project lookup failed");
      },
      boardQuery: async () => "query",
      createIssue: async () => ({
        number: 43,
        node_id: "I_43",
        html_url: "https://github.com/acme/app/issues/43",
      }),
      addToBoard: async () => "item",
      issueRequest: async () => ({}),
    };
    const proposals = new Proposals(
      { listBoards: async () => [] } as never,
      github as never,
      {} as never,
    );
    const said = await proposals.act(
      "issue",
      {
        repository: "acme/app",
        title: "Fix login",
        body: "",
        board: "acme/1",
        column: "Todo",
        sprint: "current",
      },
      { ...context, login: "alice" } as AssistantContext,
    );
    expect(said).toContain(
      "Opened <https://github.com/acme/app/issues/43|acme/app#43>",
    );
    expect(said).toContain("Placing it on the board failed");
  });
});

describe("an MCP turn", () => {
  it("has no merge, close_pr, draft_release or create_issue", async () => {
    const ran: Array<string> = [];
    const names = ["merge", "close_pr", "draft_release", "create_issue"];
    const outcome = await runTurn({
      model: calling(names),
      system: "You are Kado.",
      messages: [{ role: "user", content: [{ text: "alice: merge it" }] }],
      tools: [
        ...names.map((n) =>
          tool(n, async () => {
            ran.push(n);
            return {};
          }),
        ),
        tool("propose_issue", async () => ({})),
      ],
      context: { ...context, surface: "mcp" } as AssistantContext,
    });
    expect(outcome.kind).toBe("answered");
    expect(ran).toEqual([]);
  });
});

describe("the tools on an MCP turn", () => {
  it("are exactly the allowlist plus propose_*, and nothing added later", async () => {
    const offered: Array<string> = [];
    const everything = [
      ...MCP_ALLOWED_TOOLS,
      "propose_issue",
      "propose_card_changes",
      // mutating or admin tools, and one that doesn't exist yet
      "merge",
      "close_pr",
      "draft_release",
      "create_issue",
      "update_issue",
      "comment",
      "move_card",
      "update_branch",
      "rerun_checks",
      "pm_release",
      "pm_close_done",
      "remember",
      "forget",
      "limits",
      "some_future_mutation",
    ];
    await runTurn({
      model: {
        modelId: "test",
        converse: async ({ tools }) => {
          offered.push(...tools.map((t) => t.name));
          return {
            message: { role: "assistant", content: [{ text: "ok" }] },
            stopReason: "end_turn",
          };
        },
      },
      system: "You are Kado.",
      messages: [{ role: "user", content: [{ text: "alice: hi" }] }],
      tools: everything.map((n) => tool(n, async () => ({}))),
      context: { ...context, surface: "mcp" } as AssistantContext,
    });
    expect(offered.sort()).toEqual(
      [
        ...MCP_ALLOWED_TOOLS,
        "propose_issue",
        "propose_card_changes",
        "needs_machine",
      ].sort(),
    );
    expect([...MCP_ALLOWED_TOOLS].sort()).toEqual([
      "answer_question",
      "board_fields",
      "board_items",
      "board_overview",
      "cancel_work",
      "ci_logs",
      "deploy_status",
      "item_activity",
      "list_boards",
      "list_repositories",
      "list_roles",
      "merge_readiness",
      "read_file",
      "repository_facts",
      "search_issues",
      "send_feedback",
      "start_work",
      "work_status",
    ]);
  });
});
