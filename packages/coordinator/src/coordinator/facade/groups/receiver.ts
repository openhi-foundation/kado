import type { WiredCoordinatorContext } from "../../../substrate/middleware/context";
import type { SupersedeDeps } from "../../domains/operator/control";
import type { kadoOrgId } from "../../domains/orgs/accounts";
import type { WaitsResumeDeps } from "../../domains/waits/resume";

// Method groups depend on the domain readers, not the class they compose.
interface Receiver extends Pick<
  WiredCoordinatorContext,
  "artifacts" | "kadoOrgs"
> {
  readonly ctx: WiredCoordinatorContext;
  readonly getRepository: WiredCoordinatorContext["readRepository"];
  readonly changeFollowUp: NonNullable<WaitsResumeDeps["changeFollowUp"]>;
  readonly activeAssignment: NonNullable<SupersedeDeps["activeAssignment"]>;
  kadoOrgId(ref: Parameters<typeof kadoOrgId>[1]): ReturnType<typeof kadoOrgId>;
}

export type FacadeMethods = Record<string, (...args: never[]) => object> &
  ThisType<Receiver>;
