import type { ModelCatalog } from "@kado/protocol";
import type { AssignmentRecord } from "../../substrate/types/assignment";
import type { TaskRecord } from "../../substrate/types/task";
import {
  getHandoff as fetchHandoff,
  getRelay as fetchRelay,
  getSlackAdmin as fetchSlackAdmin,
  putHandoff as saveHandoff,
  putRelay as saveRelay,
  putSlackAdmin as saveSlackAdmin,
} from "../domains/chat/relays";
import {
  getModelCatalog as fetchModelCatalog,
  putModelCatalog as saveModelCatalog,
} from "../domains/orgs/models";
import {
  openTask as fetchOpenTask,
  putConversation as saveConversation,
} from "../domains/tasks/conversations";
import type { FacadeMethods } from "./groups/receiver";

export const handoffMethods = {
  putModelCatalog(catalog: ModelCatalog): Promise<ModelCatalog> {
    return saveModelCatalog(this.ctx, catalog);
  },

  getModelCatalog(): Promise<ModelCatalog | undefined> {
    return fetchModelCatalog(this.ctx);
  },

  /** The Slack channel the Kado team (the admin org) reads. */
  putSlackAdmin(
    team: string,
    channel: string,
  ): Promise<{ team: string; channel: string; updatedAt: string }> {
    return saveSlackAdmin(this.ctx, team, channel);
  },

  getSlackAdmin(): Promise<{ team: string; channel: string } | undefined> {
    return fetchSlackAdmin(this.ctx);
  },

  /**
   * A thread handed to the Kado team: Kado passes what's said there to
   * the team's post instead of answering itself, for a month.
   */
  putHandoff(
    conversation: string,
    admin: { team: string; channel: string; ts: string },
  ): Promise<void> {
    return saveHandoff(this.ctx, conversation, admin);
  },

  getHandoff(
    conversation: string,
  ): Promise<{ team: string; channel: string; ts: string } | undefined> {
    return fetchHandoff(this.ctx, conversation);
  },

  /** Remember which thread an admin post is about, to pass replies back. */
  putRelay(
    adminTs: string,
    thread: { team: string; channel: string; threadTs: string },
  ): Promise<void> {
    return saveRelay(this.ctx, adminTs, thread);
  },

  getRelay(
    adminTs: string,
  ): Promise<{ team: string; channel: string; threadTs: string } | undefined> {
    return fetchRelay(this.ctx, adminTs);
  },

  /** Point a conversation at a task, such as a thread asking about it. */
  putConversation(conversation: string, taskId: string): Promise<void> {
    return saveConversation(this.ctx, conversation, taskId);
  },

  /** The open task on a conversation, with its running assignment. */
  openTask(
    conversation: string,
  ): Promise<{ task: TaskRecord; active: AssignmentRecord } | undefined> {
    return fetchOpenTask(this.ctx, conversation);
  },
} satisfies FacadeMethods;
