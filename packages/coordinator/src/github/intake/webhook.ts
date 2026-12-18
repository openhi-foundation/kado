import { z } from "zod";
import type { IssueRequest } from "./issue/request";

const UserSchema = z.looseObject({
  login: z.string(),
  type: z.string().optional(),
});

const LabelSchema = z.looseObject({ name: z.string() });

const IssueSchema = z.looseObject({
  node_id: z.string().optional(),
  number: z.int(),
  title: z.string(),
  body: z.string().nullish(),
  /** How the issue's author relates to the repository, as GitHub says. */
  author_association: z.string().optional(),
  user: UserSchema.nullish(),
  html_url: z.string().optional(),
  pull_request: z.json().optional(),
  state: z.string().optional(),
  labels: z.array(LabelSchema).optional(),
  assignees: z.array(UserSchema).optional(),
  type: z.looseObject({ name: z.string() }).nullish(),
});

const ProjectItemSchema = z.looseObject({
  node_id: z.string(),
  project_node_id: z.string(),
  content_node_id: z.string().nullish(),
});

const ProjectChangesSchema = z.looseObject({
  field_value: z
    .looseObject({
      field_node_id: z.string().optional(),
      to: z
        .union([
          z.looseObject({ name: z.string().optional() }),
          z.string(),
          z.number(),
          z.null(),
        ])
        .optional(),
    })
    .optional(),
});

const ChangesSchema = z.looseObject({
  ...ProjectChangesSchema.shape,
  repository: z
    .looseObject({
      name: z.looseObject({ from: z.string().optional() }).optional(),
    })
    .optional(),
  owner: z
    .looseObject({
      from: z
        .looseObject({
          user: z.looseObject({ login: z.string().optional() }).optional(),
          organization: z
            .looseObject({ login: z.string().optional() })
            .optional(),
        })
        .optional(),
    })
    .optional(),
});

const RepositorySchema = z.looseObject({
  id: z.int(),
  name: z.string(),
  full_name: z.string(),
  default_branch: z.string(),
  owner: z.looseObject({ login: z.string(), type: z.string() }),
});

const PullRequestSchema = z.looseObject({
  number: z.int(),
  html_url: z.string().optional(),
  merged: z.boolean().optional(),
  merged_by: UserSchema.nullish(),
});

const CheckSchema = z.looseObject({
  pull_requests: z.array(z.looseObject({ number: z.int() })).optional(),
});

const ReviewSchema = z.looseObject({
  id: z.int().optional(),
  body: z.string().nullish(),
  state: z.string().optional(),
  html_url: z.string().optional(),
  submitted_at: z.string().optional(),
  user: UserSchema.nullish(),
});

const CommentSchema = z.looseObject({
  id: z.int(),
  body: z.string(),
  user: UserSchema.nullish(),
  html_url: z.string().optional(),
  created_at: z.string().optional(),
  path: z.string().optional(),
  line: z.number().nullish(),
});

export const WebhookPayloadSchema = z.looseObject({
  action: z.string().optional(),
  changes: ChangesSchema.optional(),
  projects_v2_item: ProjectItemSchema.optional(),
  pull_request: PullRequestSchema.optional(),
  requested_reviewer: z.looseObject({ login: z.string() }).optional(),
  organization: z.looseObject({ login: z.string() }).optional(),
  installation: z.looseObject({ id: z.int() }).optional(),
  repository: RepositorySchema.optional(),
  sender: UserSchema.optional(),
  issue: IssueSchema.optional(),
  assignee: UserSchema.optional(),
  /** `labeled` and `unlabeled` events: the label that changed. */
  label: LabelSchema.optional(),
  comment: CommentSchema.optional(),
  /** `organization` events: whose membership changed. */
  membership: z.looseObject({ user: UserSchema.nullish() }).optional(),
  check_suite: CheckSchema.optional(),
  check_run: CheckSchema.optional(),
  review: ReviewSchema.optional(),
  sha: z.string().optional(),
  state: z.string().optional(),
});

export type User = z.infer<typeof UserSchema>;

export type Issue = z.infer<typeof IssueSchema>;

export type WebhookPayload = z.infer<typeof WebhookPayloadSchema>;

export const GitHubEnvelopePayloadSchema = z.looseObject({
  event: z.string(),
  body: WebhookPayloadSchema,
});

export type Repository = NonNullable<WebhookPayload["repository"]>;

export type IssueDelivery = Pick<
  IssueRequest,
  "deliveryId" | "installationId" | "issue" | "repository" | "requestedBy"
>;

export type PostedComment = NonNullable<WebhookPayload["comment"]>;

export type WireGitHubEnvelopePayload = z.infer<
  typeof GitHubEnvelopePayloadSchema
>;
