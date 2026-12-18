/** An issue as the ready-column sweep reads it from its card's id. */
export interface ReadyCard {
  id?: string;
  number: number;
  title: string;
  body?: string | null;
  url: string;
  state: string;
  authorAssociation?: string;
  author?: { login: string } | null;
  issueType?: { name: string } | null;
  labels: { nodes: Array<{ name: string }> };
  assignees: { nodes: Array<{ login: string }> };
  /** Who assigned or labelled it, newest last. */
  timelineItems?: {
    nodes: Array<{
      __typename?: string;
      actor?: { login: string; __typename?: string } | null;
      assignee?: { login?: string } | null;
      label?: { name: string } | null;
    } | null>;
  };
  repository?: {
    name: string;
    nameWithOwner: string;
    defaultBranchRef?: { name: string } | null;
    owner: { login: string; __typename?: string };
  };
}

export const READY_CARDS = `query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Issue {
      id
      number
      title
      body
      url
      state
      authorAssociation
      author { login }
      issueType { name }
      labels(first: 50) { nodes { name } }
      assignees(first: 20) { nodes { login } }
      timelineItems(last: 30, itemTypes: [ASSIGNED_EVENT, LABELED_EVENT]) {
        nodes {
          __typename
          ... on AssignedEvent {
            actor { login __typename }
            assignee { ... on User { login } ... on Bot { login } }
          }
          ... on LabeledEvent {
            actor { login __typename }
            label { name }
          }
        }
      }
      repository {
        name
        nameWithOwner
        defaultBranchRef { name }
        owner { login __typename }
      }
    }
  }
}`;
