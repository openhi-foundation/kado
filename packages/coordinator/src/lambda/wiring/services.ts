import { Proposals } from "../../assistant";
import type { AssistantGitHub, AssistantToolHost } from "../../assistant";
import type { GitHubApp } from "../../github";

import { RuntimeStore } from "./store";
import { RuntimeMemory } from "./memory";
import { RuntimeModels } from "./routing";
import { RuntimeBoards } from "./boards";
import { RuntimeMedia } from "./media";

/** Only wire dependencies here. Secrets, clients and providers stay lazy. */
export const createServices = (
  host: () => Promise<AssistantToolHost | undefined>,
) => {
  const store = new RuntimeStore(host);
  const memory = new RuntimeMemory(store);
  const models = new RuntimeModels(store);

  const boards = new RuntimeBoards(store, memory, models);

  return {
    store,
    memory,
    models,
    boards,
    proposalsFor: (app: GitHubApp, reads: AssistantGitHub) =>
      new Proposals(
        store.getCoordinator(),
        reads,
        boards.boardsWith(app),
        undefined,
        memory.getMcpTools(),
      ),
    media: new RuntimeMedia(store),
  };
};

export type RuntimeServices = ReturnType<typeof createServices>;
