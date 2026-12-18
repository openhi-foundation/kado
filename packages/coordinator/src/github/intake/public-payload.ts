import type { z } from "zod";
import type { IssueRequest } from "./issue/request";
import type {
  GitHubEnvelopePayloadSchema,
  WebhookPayloadSchema,
} from "./webhook";

export type PublicWebhookPayload = z.input<typeof WebhookPayloadSchema>;

export type PublicUser = NonNullable<PublicWebhookPayload["sender"]>;

export type PublicIssue = NonNullable<PublicWebhookPayload["issue"]>;

export type PublicRepository = NonNullable<PublicWebhookPayload["repository"]>;

export type PublicComment = NonNullable<PublicWebhookPayload["comment"]>;

export type PublicMembership = NonNullable<PublicWebhookPayload["membership"]>;

export type PublicIssueTaskRequest = Omit<
  IssueRequest,
  "repository" | "issue"
> & {
  readonly repository: PublicRepository;
  readonly issue: PublicIssue;
};

export type GitHubEnvelopePayload = z.input<typeof GitHubEnvelopePayloadSchema>;
