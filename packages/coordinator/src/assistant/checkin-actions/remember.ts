import type { AssistantContext, Tool } from "../assistant";
import { Refused } from "../assistant";
import type { CheckinInput, CheckinServices } from "./input";
import { str, object, loginName } from "./input";

export const rememberPerson = (services: CheckinServices): Tool => ({
  spec: {
    name: "remember_person",
    description:
      "Save what you learn about how someone works, such as their time zone, hours, or how they like to be asked, so check-ins respect it. One fact per note.",
    inputSchema: object(
      {
        org: str("the GitHub organization"),
        login: str("their GitHub login"),
        text: str("the note"),
      },
      ["org", "login", "text"],
    ),
  },
  run: run.bind(null, services),
});

const run = async (
  { github, deps }: CheckinServices,
  input: CheckinInput,
  c: AssistantContext,
) => {
  const org = String(input.org).toLowerCase();
  github.visibleOwner(c.owners, org);

  if (!deps.memory) {
    throw new Refused("Kado can't keep notes here");
  }

  const note = await deps.memory.add(org, {
    kind: "person",
    subject: loginName.parse(input.login),
    text: String(input.text).slice(0, 500),
  });

  return { saved: { id: note.id, about: note.subject, text: note.text } };
};
