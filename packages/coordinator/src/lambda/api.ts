import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
} from "aws-lambda";
import { Router } from "../router";
import { installGfl } from "../workflows/gfl-loader";
import {
  getAccess,
  getAdminToken,
  getAssistantToolHost,
  getBoards,
  getChat,
  getCheckout,
  getCoordinator,
  getGuardReviewer,
  getIntegrations,
  getMembers,
  getMemory,
  getContextNest,
  getMemoryExtension,
  getSecrets,
  loadDecoyKey,
} from "./runtime";

installGfl();

const sqs = new SQSClient({});

let router: Promise<Router> | undefined;

const buildRouter = async () =>
  new Router({
    coordinator: getCoordinator(),
    adminToken: getAdminToken,
    integrations: await getIntegrations(),
    checkout: await getCheckout(),
    boards: await getBoards(),
    assistantTools: await getAssistantToolHost(),
    guardReviewer: getGuardReviewer(),
    memory: getMemory(),
    contextnest: getContextNest(),
    ...getMemoryExtension(),
    members: await getMembers(),
    secrets: getSecrets(),
    access: await getAccess(),
    chat: await getChat(),
    ingressQueue: {
      send: async (envelope) => {
        await sqs.send(
          new SendMessageCommand({
            QueueUrl: process.env.KADO_INGRESS_QUEUE_URL,
            MessageBody: JSON.stringify(envelope),
          }),
        );
      },
    },
  });

let routerBuiltAt = 0;

/** Rebuilt every few minutes so it picks up a reconnected GitHub App. */
const ROUTER_TTL_MS = 5 * 60_000;

const getRouter = () => {
  if (Date.now() - routerBuiltAt > ROUTER_TTL_MS) router = undefined;
  if (!router) routerBuiltAt = Date.now();
  router ??= loadDecoyKey()
    .then(buildRouter)
    .catch((error: unknown) => {
      router = undefined;
      throw error;
    });
  return router;
};

export const handler = async (
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> => {
  const body =
    event.body && event.isBase64Encoded
      ? Buffer.from(event.body, "base64").toString("utf8")
      : event.body;
  const result = await (
    await getRouter()
  ).handle({
    method: event.requestContext.http.method,
    path: event.rawPath,
    headers: event.headers,
    query: event.queryStringParameters,
    body,
  });
  const headers = { "content-type": "application/json", ...result.headers };
  return {
    statusCode: result.status,
    headers,
    // A page or a redirect sends its text as it is; everything else is JSON.
    body:
      headers["content-type"] === "application/json"
        ? JSON.stringify(result.body)
        : String(result.body ?? ""),
  };
};
