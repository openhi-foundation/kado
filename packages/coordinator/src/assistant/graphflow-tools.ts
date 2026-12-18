import type { Coordinator } from "../coordinator";
import { textValue } from "../text";
import {
  carryOutLaunch,
  matchWorkflows,
  pickWorkflow,
  planLaunch,
  type GraphflowRuntime,
  type LaunchRequest,
} from "../workflows/graphflow";
import { Refused, type AssistantContext, type Tool } from "./assistant";
import type { AssistantGitHub } from "./github";
import type { Proposals } from "./proposals";

const str = (description: string) => ({ type: "string", description });
const object = (
  properties: Record<string, unknown>,
  required: Array<string> = [],
) => ({ type: "object", properties, required });

/**
 * Tools for choosing an approved GraphFlow diagram instead of inventing a
 * process: find one for a request, see what it needs, and launch it once or
 * deploy it on a schedule. A diagram that isn't approved and verified is
 * refused, missing inputs are asked for, and one that crosses an external or
 * approval boundary (or a schedule) waits for a person to press Do it.
 */
export const graphflowTools = (deps: {
  readonly github: AssistantGitHub;
  readonly coordinator: Coordinator;
  readonly proposals: Proposals;
  readonly runtime: GraphflowRuntime;
}): Array<Tool> => {
  const { github, coordinator, proposals, runtime } = deps;

  const registryOf = async (c: AssistantContext, org: unknown) => {
    const owner = String(org);
    github.visibleOwner(c.owners, owner);
    return {
      owner,
      registry: (await coordinator.getOrgWorkflows(owner))?.config,
    };
  };

  return [
    {
      spec: {
        name: "find_workflows",
        description:
          "Match a request to the organization's registered GraphFlow (GFL) workflow diagrams. Prefer choosing one of these over inventing a process. Returns the best matches, best first.",
        inputSchema: object(
          {
            org: str("GitHub organization whose registry to search"),
            request: str("what the person asked for, in their words"),
          },
          ["org", "request"],
        ),
      },
      run: async ({ org, request }, c) => {
        const { registry } = await registryOf(c, org);
        return { workflows: matchWorkflows(registry, String(request)) };
      },
    },
    {
      spec: {
        name: "workflow_inputs",
        description:
          "What one workflow needs: its inputs and cohort parameters (required unless it has a default), whether the runtime has it approved and verified, and what boundaries it crosses. Call before launching.",
        inputSchema: object(
          {
            org: str("GitHub organization"),
            workflow: str("workflow name"),
            version: str("version; the current one when left out"),
          },
          ["org", "workflow"],
        ),
      },
      run: async ({ org, workflow, version }, c) => {
        const { owner, registry } = await registryOf(c, org);
        const picked = pickWorkflow(
          registry,
          String(workflow),
          version ? textValue.parse(version) : undefined,
        );
        if (!picked) throw new Refused(`${owner} has no such workflow`);
        const { name, version: v } = picked.resolved;
        const status = await runtime.status({
          org: owner,
          workflow: name,
          version: v,
        });
        return {
          workflow: name,
          version: v,
          title: picked.title,
          ...(picked.description ? { description: picked.description } : {}),
          inputs: picked.inputs,
          approved: status.approved,
          verified: status.verified,
          crosses: [
            ...(status.external ? ["external"] : []),
            ...(picked.resolved.steps.some((s) => s.kind === "decision")
              ? ["approval"]
              : []),
          ],
        };
      },
    },
    {
      spec: {
        name: "launch_workflow",
        description:
          "Launch an approved workflow once (mode run) or deploy it as a scheduled trigger (mode schedule). Pass only input values the person gave; if a required input is missing this says which, and you must ask them, never guess. A workflow that crosses an external or approval boundary, and every schedule, is posted for a person to confirm with Do it; don't say it started until then. Otherwise it starts and the run id and status are posted in the thread.",
        inputSchema: object(
          {
            org: str("GitHub organization"),
            workflow: str("workflow name"),
            version: str("version; the current one when left out"),
            inputs: {
              type: "object",
              description: "input name to value, as the person gave them",
            },
            mode: { type: "string", enum: ["run", "schedule"] },
            interval: str("for schedule: how often, such as daily or 4h"),
            timezone: str("for schedule: an IANA time zone"),
          },
          ["org", "workflow"],
        ),
      },
      run: async (input, c) => {
        if (c.checkin || !c.login) {
          throw new Refused("only a signed-in person can launch a workflow");
        }
        const { owner, registry } = await registryOf(c, input.org);
        const mode = input.mode ?? "run";
        if (mode !== "run" && mode !== "schedule") {
          throw new Refused(
            `mode should be "run" or "schedule", not ${JSON.stringify(mode)}`,
          );
        }
        const given = input.inputs ?? {};
        if (
          typeof given !== "object" ||
          given === null ||
          Array.isArray(given)
        ) {
          throw new Refused(
            "inputs should be an object of input name to value",
          );
        }
        await github.requireOrgMember(owner, c.login);
        const req: LaunchRequest = {
          org: owner,
          workflow: String(input.workflow),
          ...(input.version ? { version: textValue.parse(input.version) } : {}),
          inputs: given as Record<string, unknown>,
          mode,
          ...(input.interval
            ? { interval: textValue.parse(input.interval) }
            : {}),
          ...(input.timezone
            ? { timezone: textValue.parse(input.timezone) }
            : {}),
        };
        const plan = await planLaunch(registry, runtime, req);
        if (!plan.ready) {
          // Not a refusal to hide: the model needs to ask the person.
          return {
            started: false,
            problem: plan.problem,
            ...(plan.missing ? { missing: plan.missing } : {}),
          };
        }
        const { name, version } = plan.picked.resolved;
        if (plan.boundaries.length > 0 || req.mode === "schedule") {
          return {
            started: false,
            proposed: await proposals.propose(
              "workflow_launch",
              { ...req, workflow: name, version, inputs: plan.inputs },
              c,
            ),
            next: "Posted with Do it and Discard buttons. Nothing starts until a person presses Do it; don't say it's started.",
          };
        }
        const report = await carryOutLaunch(
          plan,
          runtime,
          req,
          {
            org: owner,
            thread: `${c.team}:${c.channel}:${c.threadTs}`,
            requestedBy: c.login,
          },
          `at:${new Date().toISOString()}`,
        );
        await c.post(report);
        return { started: true, report };
      },
    },
  ];
};
