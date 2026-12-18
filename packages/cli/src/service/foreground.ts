import type { HostPlatformAdapter } from "../platform/types";

export const foregroundService = (
  unsupportedMessage: string,
): HostPlatformAdapter["service"] => {
  const refuse = (): never => {
    throw new Error(unsupportedMessage);
  };

  return {
    supported: false,
    unsupportedMessage,
    serviceFile: refuse,
    renderDefinition: refuse,
    start: refuse,
    stop: refuse,
    status: refuse,
    running: () => false,
    restartIfRunning: () => false,
    uninstall: async () => refuse(),
  };
};
