import { z } from "zod";
import type { RouteRegistry } from "../registry";
import { chat } from "./device";
import { parseBody } from "../request";

const ChatBody = z.object({
  message: z.string().max(20_000).optional(),
  org: z.string().min(1).max(100),
  conversationId: z.string().min(1).max(100).optional(),
  confirm: z.array(z.string().min(1).max(100)).max(20).optional(),
});

export function chatRoutes(routes: RouteRegistry) {
  const { options } = routes;
  routes.person("POST", "/v1/me/chat", async (session, req) =>
    chat(options).chat(session.login, parseBody(ChatBody, req.body)),
  );
}
