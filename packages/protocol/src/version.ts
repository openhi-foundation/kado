/**
 * Protocol versions are integers. A worker and coordinator are compatible when
 * the worker's version falls inside the coordinator's supported range.
 */
export const PROTOCOL_VERSION = 1;
export const MIN_SUPPORTED_PROTOCOL_VERSION = 1;

export const HEADERS = {
  protocolVersion: "kado-protocol-version",
  workerVersion: "kado-worker-version",
  authorization: "authorization",
} as const;

export type Compatibility =
  | { readonly compatible: true }
  | { readonly compatible: false; readonly message: string };

export const checkCompatibility = (
  clientVersion: number | undefined,
  supported: { min: number; max: number } = {
    min: MIN_SUPPORTED_PROTOCOL_VERSION,
    max: PROTOCOL_VERSION,
  },
): Compatibility => {
  if (clientVersion === undefined || !Number.isInteger(clientVersion)) {
    return {
      compatible: false,
      message: `missing or invalid ${HEADERS.protocolVersion} header`,
    };
  }
  if (clientVersion < supported.min) {
    return {
      compatible: false,
      message: `worker protocol ${clientVersion} is older than the coordinator supports (${supported.min} to ${supported.max}); upgrade the worker`,
    };
  }
  if (clientVersion > supported.max) {
    return {
      compatible: false,
      message: `worker protocol ${clientVersion} is newer than the coordinator supports (${supported.min} to ${supported.max}); upgrade the coordinator`,
    };
  }
  return { compatible: true };
};
