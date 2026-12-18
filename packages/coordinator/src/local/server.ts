import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { decoyKeyFromEnv, setDecoyKey, type RateLookup } from "@kado/protocol";
import { CliAccess, orgInstalledCheck, orgRoleCheck } from "../access";
import { EngineCards } from "../engine-cards";
import { FileArtifactStore } from "../artifacts";
import type { AssistantToolHost } from "../assistant/host";
import type { CheckoutProvider } from "../checkout";
import { createDocumentClient } from "../client";
import { memoryProviderOf } from "../contextnest";
import { Coordinator } from "../coordinator";
import {
  boardAdapterTargets,
  type BoardAdapterRegistration,
} from "../board-adapter";
import { Dispatcher, LogDeliveryTarget } from "../delivery";
import {
  GitHubApp,
  GitHubBoards,
  GitHubCheckout,
  GitHubDeliveryTarget,
  GitHubIntegration,
  GitHubPullRequests,
  GitHubUserSignIn,
  githubWorkflowCards,
  memberCheck,
  QaStarter,
  type GitHubAppSettings,
} from "../github";
import { newSecret, sha256 } from "../ids";
import { IngressProcessor, IntegrationRegistry } from "../ingress";
import { MemoryDeliveryTarget, OrgMemory } from "../memory";
import { routedMemory } from "../memory-provider";
import { Router } from "../router";
import { textValue } from "../text";
import { MemorySecretValues, SecretStore } from "../secrets";
import { DynamoWorkflowRunStore } from "../workflows";
import { installGfl } from "../workflows/gfl-loader";
import { LOCAL_AWS_CONFIG } from "./dynamodb-local";

export interface LocalCoordinatorOptions {
  readonly dynamoEndpoint: string;
  readonly tableName: string;
  readonly dataDir: string;
  readonly port?: number;
  readonly adminToken?: string;
  readonly leaseMs?: number;
  readonly idlePollMs?: number;
  /** Boards a product adds beside GitHub; each delivers its own source kind. */
  readonly boardAdapters?: ReadonlyArray<BoardAdapterRegistration>;
  /** The provider's published rates, to price what models used. */
  readonly rates?: RateLookup;
  /** Each organization's monthly cap in dollars until one is set. */
  readonly defaultMonthlyCapUsd?: number;
  /** Interval for lease expiry and outbox redrive; the scheduler's job in AWS. */
  readonly recoveryIntervalMs?: number;
  readonly log?: (line: string) => void;
  /** Connect GitHub; webhooks must reach this server for it to receive work. */
  readonly github?: GitHubAppSettings;
  /** Checkouts for cloud workers when GitHub is not connected (tests). */
  readonly checkout?: CheckoutProvider;
  /** Kado's tools for runs' agents, behind the guard (tests). */
  readonly assistantTools?: (coordinator: Coordinator) => AssistantToolHost;
}

export interface LocalCoordinator {
  readonly url: string;
  readonly adminToken: string;
  readonly coordinator: Coordinator;
  /** Run one recovery pass now, as the scheduled Lambda would. */
  recover(): Promise<void>;
  close(): Promise<void>;
}

const readBody = (request: IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

/**
 * The coordinator as one local process: the same router, coordinator, and
 * recovery logic the Lambda handlers run, against DynamoDB Local.
 */
export const startLocalCoordinator = async (
  options: LocalCoordinatorOptions,
): Promise<LocalCoordinator> => {
  const envDecoyKey = decoyKeyFromEnv(process.env);
  if (envDecoyKey) setDecoyKey(envDecoyKey);
  const adminToken = options.adminToken ?? `kat_${newSecret()}`;
  const artifacts = new FileArtifactStore(join(options.dataDir, "artifacts"));
  const app = options.github ? new GitHubApp(options.github) : undefined;
  const coordinator = new Coordinator({
    client: createDocumentClient({
      ...LOCAL_AWS_CONFIG,
      endpoint: options.dynamoEndpoint,
    }),
    tableName: options.tableName,
    artifacts,
    leaseMs: options.leaseMs,
    idlePollMs: options.idlePollMs,
    rates: options.rates,
    defaultMonthlyCapUsd: options.defaultMonthlyCapUsd,
  });
  const log = (line: Record<string, unknown>) =>
    options.log?.(JSON.stringify(line));
  // A local installation has no secret store for nest keys, so it reads
  // Kado's own notes only.
  const memory = routedMemory(
    new OrgMemory(
      createDocumentClient({
        ...LOCAL_AWS_CONFIG,
        endpoint: options.dynamoEndpoint,
      }),
      options.tableName,
      undefined,
      coordinator.kadoOrgs,
    ),
    memoryProviderOf(coordinator),
  );
  const members = app ? memberCheck(app) : undefined;
  // Logins for QA runs, kept in memory: a local installation forgets them
  // when it stops, and never writes them to disk.
  const secrets = new SecretStore(
    createDocumentClient({
      ...LOCAL_AWS_CONFIG,
      endpoint: options.dynamoEndpoint,
    }),
    options.tableName,
    new MemorySecretValues(),
    undefined,
    coordinator.kadoOrgs,
  );
  const qa = app
    ? new QaStarter(app, coordinator, memory, secrets, log)
    : undefined;
  const boards = app ? new GitHubBoards(app, coordinator, log) : undefined;
  const integrations = new IntegrationRegistry(
    app && options.github
      ? [
          new GitHubIntegration(
            app,
            options.github.webhookSecret,
            log,
            boards,
            new GitHubPullRequests(
              app,
              coordinator,
              boards,
              undefined,
              memory,
            ).withQa(qa),
            undefined,
            memory,
            coordinator,
          )
            .withQa(qa)
            .withWorkflows(
              boards
                ? githubWorkflowCards(
                    app,
                    coordinator,
                    boards,
                    new DynamoWorkflowRunStore(
                      createDocumentClient({
                        ...LOCAL_AWS_CONFIG,
                        endpoint: options.dynamoEndpoint,
                      }),
                      options.tableName,
                    ),
                    undefined,
                    log,
                  )
                : undefined,
            ),
        ]
      : [],
  );
  const processor = new IngressProcessor(coordinator, integrations);
  const dispatcher = new Dispatcher(
    coordinator,
    [
      new MemoryDeliveryTarget(coordinator, memory, members, log),
      ...(app
        ? [
            new GitHubDeliveryTarget(
              app,
              coordinator,
              artifacts,
              boards,
              memory,
            ).withQa({ secrets }),
          ]
        : []),
      ...boardAdapterTargets(coordinator, options.boardAdapters),
    ],
    new LogDeliveryTarget(options.log),
  );
  // CLI sign-in, when GitHub is connected with the App's OAuth client.
  const access =
    app && options.github
      ? new CliAccess({
          client: createDocumentClient({
            ...LOCAL_AWS_CONFIG,
            endpoint: options.dynamoEndpoint,
          }),
          tableName: options.tableName,
          coordinator,
          ...(options.github.clientId && options.github.clientSecret
            ? {
                signIn: new GitHubUserSignIn(
                  app,
                  {
                    clientId: options.github.clientId,
                    clientSecret: options.github.clientSecret,
                  },
                  options.github.apiUrl,
                ),
              }
            : {}),
          stateKey: sha256(`kado-cli-sign-in:${adminToken}`),
          role: orgRoleCheck(app),
          installed: orgInstalledCheck(app),
        })
      : undefined;
  installGfl();
  const router = new Router({
    coordinator,
    ...(options.assistantTools
      ? { assistantTools: options.assistantTools(coordinator) }
      : {}),
    adminToken: async () => adminToken,
    access,
    engine: new EngineCards(
      createDocumentClient({
        ...LOCAL_AWS_CONFIG,
        endpoint: options.dynamoEndpoint,
      }),
      options.tableName,
    ),
    integrations,
    checkout: app ? new GitHubCheckout(app) : options.checkout,
    secrets,
    boards,
    memory,
    members,
    ingressQueue: {
      send: async (envelope) => {
        await processor.process([
          { messageId: envelope.deliveryId, body: JSON.stringify(envelope) },
        ]);
      },
    },
  });

  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://localhost");
      const result = await router.handle({
        method: request.method ?? "GET",
        path: url.pathname,
        headers: request.headers as Record<string, string | undefined>,
        query: Object.fromEntries(url.searchParams),
        body: await readBody(request),
      });
      const headers = {
        "content-type": "application/json",
        ...result.headers,
      };
      response.writeHead(result.status, headers);
      response.end(
        headers["content-type"] === "application/json"
          ? JSON.stringify(result.body)
          : textValue.parse(result.body ?? ""),
      );
      // Locally the outbox is dispatched right after each request; in AWS the
      // table stream does this.
      await dispatcher.dispatch(await coordinator.pendingOutbox());
    })().catch((error: unknown) => {
      options.log?.(String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(options.port ?? 0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;

  const recover = async () => {
    await coordinator.expireLeases();
    await coordinator.releaseHeld();
    await dispatcher.redrive(0);
  };
  const timer = options.recoveryIntervalMs
    ? setInterval(
        () =>
          void recover().catch((error: unknown) => {
            options.log?.(
              `recovery failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }),
        options.recoveryIntervalMs,
      )
    : undefined;

  return {
    url: `http://127.0.0.1:${port}`,
    adminToken,
    coordinator,
    recover,
    close: async () => {
      if (timer) clearInterval(timer);
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
};
