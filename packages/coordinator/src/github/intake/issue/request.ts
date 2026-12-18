import type { FoundImage } from "../../../attachments";
import type { Issue, Repository } from "../webhook";

type IssueRequestIssue = Pick<
  Issue,
  | "node_id"
  | "number"
  | "title"
  | "body"
  | "author_association"
  | "user"
  | "html_url"
  | "state"
  | "labels"
  | "assignees"
  | "type"
> & {
  pull_request?: unknown;
};

export interface WorkRequest {
  readonly repository: string;
  readonly number: number;
  readonly requestedBy: string;
  readonly images?: ReadonlyArray<FoundImage>;
  /** The open PR whose branch the change goes onto, when asked. */
  readonly onto?: { readonly pullNumber: number; readonly headRef: string };
  /** The role to work it in, by name, as the router or a person picked it. */
  readonly role?: string;
  /** Explicitly proceed without waiting for open dependencies to land. */
  readonly overrideDependencies?: boolean;
}

export interface IssueRequest extends Pick<
  WorkRequest,
  "requestedBy" | "images" | "onto" | "role"
> {
  readonly deliveryId: string;
  readonly installationId: number;
  readonly repository: Repository;
  readonly issue: IssueRequestIssue;
  readonly trigger: string;
  /** Asked in a new issue's own text, so its card isn't on a board yet. */
  readonly fresh?: boolean;
  readonly comment?: string;
}
