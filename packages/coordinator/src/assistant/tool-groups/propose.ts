import type { ProposalKind, Proposals } from "../proposals";
import type { Tool } from "../assistant";

export const proposalTool =
  (proposals: Proposals) =>
  (
    kind: ProposalKind,
    description: string,
    schema: Tool["spec"]["inputSchema"],
  ): Tool => ({
    spec: { name: `propose_${kind}`, description, inputSchema: schema },
    run: async (input, c) => ({
      proposed: await proposals.propose(kind, input, c),
      next: "Posted with Do it and Discard buttons. Nothing changes until a person presses Do it; don't say it's done.",
    }),
  });
