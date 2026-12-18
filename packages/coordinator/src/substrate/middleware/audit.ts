import type { AuditEvent } from "../../regulated";
import type { CoordinatorAuditDeps } from "./context";

export type AuditStoreKind = "tasks" | "leases" | "budgets";

export type AuditAction = "read" | "write";

export interface AuditStoreInput {
  readonly store: AuditStoreKind;
  readonly action: AuditAction;
  readonly operation: string;
  readonly owner: string;
  readonly subject?: string;
}

export interface AuditScopedArgs {
  readonly operation: string;
  readonly action: AuditAction;
  readonly owner: string;
  readonly subject?: string;
}

export const auditStore = async (
  deps: CoordinatorAuditDeps,
  input: AuditStoreInput,
): Promise<void> => {
  if (!deps.audit) {
    return;
  }

  const base: AuditEvent = {
    at: deps.now().toISOString(),
    action: input.action,
    outcome: "allowed",
    store: input.store,
    owner: input.owner,
    operation: input.operation,
    protectedData: deps.protectedData,
  };

  const event: AuditEvent =
    input.subject !== undefined ? { ...base, subject: input.subject } : base;

  await deps.audit(event);
};

export const auditBudget = (
  deps: CoordinatorAuditDeps,
  args: AuditScopedArgs,
): Promise<void> => auditStore(deps, { store: "budgets", ...args });

export const auditTask = (
  deps: CoordinatorAuditDeps,
  args: AuditScopedArgs,
): Promise<void> => auditStore(deps, { store: "tasks", ...args });

export const auditTaskWrite = (
  deps: CoordinatorAuditDeps,
  operation: string,
  subject: string,
): Promise<void> =>
  auditStore(deps, {
    store: "tasks",
    action: "write",
    operation,
    owner: "*",
    subject,
  });

export const auditTaskRead = (
  deps: CoordinatorAuditDeps,
  operation: string,
  subject?: string,
): Promise<void> =>
  auditStore(deps, {
    store: "tasks",
    action: "read",
    operation,
    owner: "*",
    subject,
  });

export const auditLeaseWrite = (
  deps: CoordinatorAuditDeps,
  operation: string,
  subject?: string,
): Promise<void> =>
  auditStore(deps, {
    store: "leases",
    action: "write",
    operation,
    owner: "*",
    subject,
  });

export const auditLeaseRead = (
  deps: CoordinatorAuditDeps,
  operation: string,
  subject?: string,
): Promise<void> =>
  auditStore(deps, {
    store: "leases",
    action: "read",
    operation,
    owner: "*",
    subject,
  });
