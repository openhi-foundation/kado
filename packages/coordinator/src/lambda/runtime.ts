import { createAccess } from "./wiring/access";
import { RuntimeChat } from "./wiring/chat";
import { RuntimeDelivery } from "./wiring/delivery";
import { RuntimeIntegrations } from "./wiring/integrations";
import { createServices } from "./wiring/services";
import { RuntimeTools } from "./wiring/tools";

// One graph per Lambda container. Held actions only resolve the tool host
// on replay, after the coordinator has installed its outbound gate.
const services = createServices(() => tools.getAssistantToolHost());

const tools = new RuntimeTools(services);

const chat = new RuntimeChat(services, tools);

export const {
  getCoordinator,
  getHeld,
  getGitHubSettings,
  getMembers,
  getCheckout,
  slackReplies,
} = services.store;

export const {
  getMemory,
  getContextNest,
  getOpenHiSync,
  getMcpTools,
  getSecrets,
  installMemoryExtension,
  getMemoryExtension,
} = services.memory;

export const { getGuardReviewer } = services.models;

export const {
  getBoards,
  getPullRequests,
  getWorkflowCards,
  workflowCardsWith,
  leadWith,
} = services.boards;

export const { getChat, setInvocationDeadline } = chat;

export const { getAssistantToolHost } = tools;

export const getAccess = () => createAccess(services.store);

export const { getDispatcher, installBoardAdapters } = new RuntimeDelivery(
  services,
);

export const { getIntegrations } = new RuntimeIntegrations(
  services,
  chat,
  tools,
);

export type { MemoryExtension } from "./wiring/memory";

export {
  getAdminToken,
  loadDecoyKey,
  getEngineCards,
} from "./wiring/environment";

export { slackInstalls } from "./wiring/settings";

export { parseConnectionKeys } from "./wiring/keys";

export { getMcp } from "./wiring/chat";

export {
  installModelProviders,
  resolveOptionalRouter,
  resolveRuntimeModel,
} from "./wiring/models";
