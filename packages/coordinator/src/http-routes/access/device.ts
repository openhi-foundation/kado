import type { RouterOptions } from "../../router";
import { CoordinatorError } from "../../errors";
import type { RouteRegistry } from "../registry";
import { parseBody, publicUrl } from "../request";
import { DeviceStartRequest, DeviceTokenRequest } from "@kado/protocol";

export const chat = (options: RouterOptions) => {
  if (!options.chat) {
    throw new CoordinatorError(
      "not_found",
      "kado chat is not set up on this installation",
    );
  }

  return options.chat;
};

export function deviceRoutes(routes: RouteRegistry) {
  const { options } = routes;
  routes.add("POST", "/v1/auth/device", async (req) => {
    const { machineName } = parseBody(DeviceStartRequest, req.body);

    return {
      status: 200,
      body: await routes.access().startDevice(publicUrl(req), machineName),
    };
  });
  routes.add("GET", "/v1/auth/device", async (req) =>
    routes.access().devicePage(req.query ?? {}),
  );
  routes.add("POST", "/v1/auth/device/token", async (req) => ({
    status: 200,
    body: await routes
      .access()
      .pollDevice(parseBody(DeviceTokenRequest, req.body).deviceCode),
  }));
  routes.person("GET", "/v1/me", async (session) => ({
    login: session.login,
  }));
  routes.person("DELETE", "/v1/me/session", async (session) => {
    await routes.access().signOut(session);

    return { signedOut: true };
  });
  routes.person("GET", "/v1/me/orgs", async (session) => ({
    orgs: await chat(options).orgsOf(session.login),
  }));
}
