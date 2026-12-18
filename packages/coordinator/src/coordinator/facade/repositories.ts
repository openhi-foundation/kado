import type { LocalOutcome, RepositorySettings } from "@kado/protocol";
import type { RepositoryRecord } from "../../substrate/types/common";
import type { LocalRunsRecord } from "../../substrate/types/org";
import {
  getRepository as fetchRepository,
  listRepositories as fetchRepositories,
  putRepository as saveRepository,
  removeRepository as deleteRepository,
  repositoriesOf as fetchRepositoriesOf,
} from "../domains/repositories/store";
import { moveRepository as relocateRepository } from "../domains/repositories/lifecycle";
import {
  getLocalRuns as fetchLocalRuns,
  recordLocalOutcome as saveLocalOutcome,
  resetLocalRuns as clearLocalRuns,
} from "../domains/workers/local-runs";
import type { FacadeMethods } from "./groups/receiver";

export const repositoryMethods = {
  getLocalRuns(repository: string): Promise<LocalRunsRecord | undefined> {
    return fetchLocalRuns(this.ctx, repository);
  },

  recordLocalOutcome(
    repository: string,
    outcome: Omit<LocalOutcome, "at">,
  ): Promise<LocalRunsRecord> {
    return saveLocalOutcome(this.ctx, repository, outcome);
  },

  resetLocalRuns(repository: string): Promise<void> {
    return clearLocalRuns(this.ctx, repository);
  },

  putRepository(
    name: string,
    settings: RepositorySettings,
  ): Promise<RepositoryRecord> {
    return saveRepository(this.ctx, name, settings);
  },

  getRepository(name: string): Promise<RepositoryRecord | undefined> {
    return fetchRepository(this.ctx, name);
  },

  listRepositories(): Promise<Array<RepositoryRecord>> {
    return fetchRepositories(this.ctx);
  },

  removeRepository(name: string): Promise<void> {
    return deleteRepository(this.ctx, name);
  },

  moveRepository(from: string, to: string): Promise<number> {
    return relocateRepository(this.ctx, from, to);
  },

  repositoriesOf(owner: string): Promise<Array<string>> {
    return fetchRepositoriesOf(this.ctx, owner);
  },
} satisfies FacadeMethods;
