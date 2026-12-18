import { URGENT_REASONS } from "../../../checkins/changes";
import type { AssistantContext, Tool } from "../../assistant";
import { Refused } from "../../assistant";
import type { CheckinInput, CheckinServices } from "../input";
import { str, object, loginName } from "../input";
import { selectAsks } from "./select";
import { validateAsks } from "./validate";
import { recipient } from "./recipient";
import { sendUrgent } from "./delivery";

export const urgentDm = (services: CheckinServices): Tool => ({
  spec: {
    name: "urgent_dm",
    description:
      "DM one person about urgent items. An item checkin_changes reported in the summary is not DM'd again; the DM is for urgent items it left out or that reached you another way. Urgent means: it blocks a release or prod; a security fix has red CI; a run stopped waiting on their answer; or they've been nudged twice with no reply. Put all of one person's urgent items in one call: at most one DM per person per check-in, and only in their working hours (pass their timeZone if you know it from kado-notes). The DM says what's needed, your pick and the link, nothing else. Their reply counts the same as a reply in the channel. An item whose fresh retry is still running is left out: nobody is asked until the retry fails or stalls. An item checkin_changes already reported in this check-in is left out too, so each item is surfaced once.",
    inputSchema: object(
      {
        person: str("GitHub login"),
        taskId: str("the stopped run waiting on them, if any"),
        timeZone: str("their IANA time zone, if it differs from the org's"),
        items: {
          type: "array",
          items: object(
            {
              item: str("owner/repo#number"),
              reason: { type: "string", enum: [...URGENT_REASONS] },
              ask: str("what's needed from them, as a question"),
              pick: str('what you\'d do, e.g. "bump it"'),
              url: str(
                "link to what they act on: for a merge, review or answer on a PR, the PR itself (its /pull/ URL), not the run's issue",
              ),
              title: str("the item's title"),
            },
            ["item", "reason", "ask", "pick", "url"],
          ),
        },
      },
      ["person", "items"],
    ),
  },
  run: run.bind(null, services),
});

const run = async (
  services: CheckinServices,
  input: CheckinInput,
  c: AssistantContext,
) => {
  if (!c.checkin) {
    throw new Refused("only a check-in sends these DMs");
  }

  const person = loginName.parse(input.person);
  const { items: asks, leftOut } = await selectAsks(services, input, c);
  const { deps } = services;

  if (!deps.direct) {
    throw new Refused("DMs aren't set up here");
  }

  const items = await validateAsks(services, c, asks);
  const to = await recipient(services, c, { input, items, person });
  await sendUrgent(services.coordinator, c, {
    ...to,
    direct: deps.direct.bind(deps),
  });

  return {
    dm: person,
    items: items.map((i) => i.item),
    ...(leftOut.length > 0 && { leftOut }),
  };
};
