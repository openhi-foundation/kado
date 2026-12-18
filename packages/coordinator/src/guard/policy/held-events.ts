import type { HeldRecord, HeldWhere } from "../../substrate/types/guard";
import type { HeldDecider } from "./held-access";
import { ownerOf, securityLog } from "../log";
import type { Guard } from "../module";

export type PendingHold = Omit<HeldRecord, "createdAt" | "expiresAt">;

const heldOwner = (where: HeldWhere | undefined) =>
  where?.kind === "github"
    ? ownerOf(where.repository)
    : where?.team || undefined;

export const logHold = (record: PendingHold) => {
  const owner = heldOwner(record.where);

  const line = {
    rule: record.rule,
    what: record.what,
    ...(owner && { owner }),
    ...(record.assignmentId && { assignmentId: record.assignmentId }),
  };

  securityLog({ msg: "kado.guard", decision: "hold", ...line });

  if (record.rule === "decoy") {
    securityLog({ msg: "kado.decoy_hit", ...line });
  }
};

export const heldEvent = async (
  guard: Pick<Guard, "recordGuardEvent">,
  record: PendingHold,
  { what, by }: { what: "hold" | "allowed" | "dropped"; by?: HeldDecider },
) => {
  if (!record.assignmentId) {
    return;
  }

  await guard
    .recordGuardEvent(record.assignmentId, {
      verdict: what,
      held: record.id,
      rule: record.rule,
      reason: record.reason,
      action: record.send.kind === "tool" ? record.send.tool : record.send.kind,
      ...(by?.login && { decidedBy: by.login }),
    })
    .catch(() => undefined);
};
