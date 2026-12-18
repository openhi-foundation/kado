import type { Coordinator } from "./coordinator";
import { CoordinatorError } from "./errors";
import type { DeliveryTarget } from "./delivery";

/**
 * A board a product adds beside GitHub and Slack: it delivers the status
 * updates of tasks whose source has this `kind`. `create` gets the
 * coordinator once, when the dispatcher is built.
 */
export interface BoardAdapterRegistration {
  readonly kind: string;
  create(deps: { readonly coordinator: Coordinator }): DeliveryTarget;
}

/** Source kinds Kado ships; a product's board adapter can't take these. */
export const BUILT_IN_BOARD_KINDS: ReadonlyArray<string> = [
  "github",
  "slack",
  "teams",
  "memory",
  "log",
];

/**
 * The delivery targets for a product's board adapters. Throws when one
 * would replace a Kado kind or repeats another.
 */
export const boardAdapterTargets = (
  coordinator: Coordinator,
  registrations: ReadonlyArray<BoardAdapterRegistration> = [],
): Array<DeliveryTarget> => {
  const seen = new Set<string>();
  return registrations.map((registration) => {
    if (BUILT_IN_BOARD_KINDS.includes(registration.kind)) {
      throw new CoordinatorError(
        "bad_request",
        `board adapter ${registration.kind} would replace a Kado one; give it another kind`,
      );
    }
    if (seen.has(registration.kind)) {
      throw new CoordinatorError(
        "bad_request",
        `two board adapters are named ${registration.kind}`,
      );
    }
    seen.add(registration.kind);
    const target = registration.create({ coordinator });
    if (target.kind !== registration.kind) {
      throw new CoordinatorError(
        "bad_request",
        `board adapter ${registration.kind} created a target of kind ${target.kind}`,
      );
    }
    return target;
  });
};
