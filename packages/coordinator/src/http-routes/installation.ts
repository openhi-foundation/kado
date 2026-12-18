import type { RouteRegistry } from "./registry";
import {
  MIN_SUPPORTED_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
} from "@kado/protocol";
import {
  authConfig,
  installScript,
  DEFAULT_DIST_BASE,
} from "../installation-info";
import { publicUrl } from "./request";

export const COORDINATOR_VERSION = "0.1.0";

export function installationRoutes(routes: RouteRegistry) {
  const { options } = routes;
  routes.add("GET", "/v1/health", async () => ({
    status: 200,
    body: {
      ok: true,
      protocol: {
        min: MIN_SUPPORTED_PROTOCOL_VERSION,
        max: PROTOCOL_VERSION,
      },
      coordinatorVersion: COORDINATOR_VERSION,
    },
  }));

  // Public: what `kado login` asks before it signs in.
  // Not cacheable: both answers carry a host taken from the request.
  routes.add("GET", "/v1/auth/config", async (req) => ({
    status: 200,
    headers: { "cache-control": "no-store" },
    body: authConfig({
      url: publicUrl(req),
      info: options.installation,
      signIn: Boolean(options.access),
      chat: Boolean(options.chat),
      builtInMemory: options.builtInMemory,
      contextnest: Boolean(options.contextnest),
    }),
  }));
  routes.add("GET", "/install.sh", async (req) => ({
    status: 200,
    headers: {
      "content-type": "text/x-shellscript; charset=utf-8",
      "cache-control": "no-store",
    },
    body: installScript(
      publicUrl(req),
      options.installation?.distBase ?? DEFAULT_DIST_BASE,
    ),
  }));
}
