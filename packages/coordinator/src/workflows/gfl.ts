import type { GflWorkflow } from "@kado/protocol";

/**
 * Reads GFL text into the stored workflow object. Only a build that has the
 * GFL package provides one (the hosted build, through gfl-loader.ts); a build
 * without it takes workflow objects and refuses GFL text by name.
 */
export type GflReader = (text: string) => GflWorkflow;

let reader: GflReader | undefined;

/** Install the reader; the hosted entry points call this once at start. */
export const useGflReader = (read: GflReader | undefined): void => {
  reader = read;
};

export const gflReader = (): GflReader | undefined => reader;
