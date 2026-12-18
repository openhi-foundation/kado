import type { Tool } from "../assistant";
import type { AssistantDeps } from "./access";
import {
  object,
  str,
  loginNames,
  loginName,
  logins as loginList,
} from "../checkin-actions/input";
import { Refused } from "../assistant";

const mentionLinks = (
  input: Parameters<Tool["run"]>[0],
  c: Parameters<Tool["run"]>[1],
) => {
  if (c.checkin || !c.login) {
    throw new Refused("only a signed-in person can tell you who someone is");
  }

  const login = loginName.parse(input.login).trim();

  if (!/^[\w-]+$/.test(login)) {
    throw new Refused(`${login} isn't a GitHub login`);
  }

  const match = /^<?@?([UW][A-Z0-9]+)(\|[^>]*)?>?$/.exec(
    String(input.slack).trim(),
  );

  if (!match) {
    throw new Refused(
      "use their Slack mention from the message, like <@U123>; if they didn't @-mention the person, ask them to",
    );
  }

  return { login, user: match[1] };
};

export const slackMentions = ({ coordinator }: AssistantDeps): Tool => ({
  spec: {
    name: "slack_mentions",
    description:
      "How to mention people in Slack, by GitHub login. Use the mention it returns, like <@U123>, whenever you name someone in Slack. Logins with no mention aren't linked to anyone in this workspace yet.",
    inputSchema: object(
      {
        logins: loginList("GitHub logins"),
      },
      ["logins"],
    ),
  },
  run: async (input, c) => {
    const logins = loginNames
      .parse(input.logins ?? [])
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 50);

    const found = await coordinator.slackMentions(c.team, logins);

    return {
      people: logins.map((login) => {
        const m = found.get(login.toLowerCase());

        return m
          ? { login, mention: `<@${m.user}>` }
          : { login, mention: null };
      }),
      ...(logins.some((l) => !found.has(l.toLowerCase())) && {
        next: "Name anyone without a mention by their GitHub login in plain text, and ask who they are in Slack. When someone tells you, save it with link_person.",
      }),
    };
  },
});

export const linkPerson = ({ coordinator }: AssistantDeps): Tool => ({
  spec: {
    name: "link_person",
    description:
      'Save who a GitHub login is in this Slack workspace, when someone tells you ("unkaren is @Karen"), so you can mention them. It\'s only for mentions; it grants nothing.',
    inputSchema: object(
      {
        login: str("their GitHub login"),
        slack: str(
          "their Slack mention as it appears in the message, like <@U123>",
        ),
      },
      ["login", "slack"],
    ),
  },
  run: async (input, c) => {
    const { login, user } = mentionLinks(input, c);

    const known = (await coordinator.slackMentions(c.team, [login])).get(
      login.toLowerCase(),
    );

    if (known?.how === "signed_in" && known.user !== user) {
      throw new Refused(
        `${login} signed in to Kado as <@${known.user}>, so that's who they are`,
      );
    }

    await coordinator.putSlackMention(c.team, login, user, c.user);

    return { linked: { login, mention: `<@${user}>` } };
  },
});
