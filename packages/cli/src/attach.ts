import {
  CloudFormationClient,
  DescribeStacksCommand,
} from "@aws-sdk/client-cloudformation";
import type { Installation } from "./installation";

type Outputs = Record<string, string>;

const stackOutputs = async (
  client: Pick<CloudFormationClient, "send">,
  stackName: string,
): Promise<Outputs | undefined> => {
  try {
    const { Stacks } = await client.send(
      new DescribeStacksCommand({ StackName: stackName }),
    );
    return Object.fromEntries(
      (Stacks?.[0]?.Outputs ?? []).map((o) => [
        o.OutputKey ?? "",
        o.OutputValue ?? "",
      ]),
    );
  } catch (error) {
    if (/does not exist/.test(String((error as Error).message))) {
      return undefined;
    }
    throw error;
  }
};

/**
 * What `kado deploy` would have saved, read back from an installation
 * someone else deployed (CI, another operator). The cloud worker stack is
 * optional.
 */
export const attachInstallation = async (args: {
  name: string;
  region: string;
  profile: string;
  client?: Pick<CloudFormationClient, "send">;
}): Promise<Installation & { url: string }> => {
  const client =
    args.client ??
    new CloudFormationClient({ region: args.region, profile: args.profile });
  const app = await stackOutputs(client, `${args.name}-app`);
  if (!app?.ApiUrl) {
    throw new Error(
      `no ${args.name}-app stack with an ApiUrl output in ${args.region}; deploy it first`,
    );
  }
  const worker = await stackOutputs(client, `${args.name}-worker`);
  return {
    name: args.name,
    region: args.region,
    profile: args.profile,
    url: app.ApiUrl,
    adminSecretArn: app.AdminSecretArn,
    gitHubSecretArn: app.GitHubSecretArn,
    gitHubAccountSecretArn: app.GitHubAccountSecretArn,
    slackSecretArn: app.SlackSecretArn,
    slackInstallsSecretArn: app.SlackInstallsSecretArn,
    modelKeysSecretArn: app.ModelKeysSecretArn,
    figmaSecretArn: app.FigmaSecretArn,
    contextNestSecretArn: app.ContextNestSecretArn,
    agentCredentialsSecretArn: worker?.AgentCredentialsSecretArn,
  };
};
