import type { OrgNote, StatementKind } from "@kado/protocol";
import {
  basicSchema,
  goalSchema,
  groupSchema,
  organizationSchema,
  personSchema,
  provenanceSchema,
  type Basic,
  type Extension,
  type Goal,
  type Group,
  type Organization,
  type Person,
  type Provenance,
  type Provenance_Agent,
  type Reference,
} from "@openhi/types";
import { CoordinatorError } from "./errors";

/*
 * Goals, constraints, decisions and owners as OHIR resources (`@openhi/types`):
 * goal -> Goal; owner, constraint and decision -> Basic with a Kado code. Who
 * said it, where, which run and Kado's own part go in a Provenance, and the
 * people, teams and organization they point to are minimal Person, Group and
 * Organization resources. What OHIR has no field for goes in Kado extensions.
 * Basic holds owners, constraints and decisions until OHIR has Responsibility
 * and Decision, so their extensions are shaped like those: an owner's
 * `responsible-party`, `responsibility-scope` and `responsibility-role`, and a
 * constraint's or decision's `statement`, `statement-subject` and
 * `supersedes`. The content moves across unchanged.
 */

/** Kado's own code systems and extensions. */
export const KADO_BASE = "https://kado.openhi.org";
export const STATEMENT_CODE_SYSTEM = `${KADO_BASE}/CodeSystem/statement`;
export const SOURCE_CODE_SYSTEM = `${KADO_BASE}/CodeSystem/note-source`;
export const AGENT_CODE_SYSTEM = `${KADO_BASE}/CodeSystem/agent-type`;
export const GITHUB_SYSTEM = "https://github.com";
const EXT = `${KADO_BASE}/StructureDefinition`;

/** The Kado extensions a statement carries. */
export const EXTENSION = {
  subject: `${EXT}/statement-subject`,
  party: `${EXT}/responsible-party`,
  scope: `${EXT}/responsibility-scope`,
  role: `${EXT}/responsibility-role`,
  repository: `${EXT}/repository`,
  text: `${EXT}/statement`,
  status: `${EXT}/status`,
  supersedes: `${EXT}/supersedes`,
  link: `${EXT}/link`,
  lastRef: `${EXT}/last-ref`,
  count: `${EXT}/count`,
  createdAt: `${EXT}/created-at`,
  lastSeenAt: `${EXT}/last-seen-at`,
  run: `${EXT}/run`,
} as const;

/** One statement as the resources that make it up. */
export interface StatementResources {
  readonly statement: Goal | Basic;
  readonly provenance: Provenance;
  readonly people: ReadonlyArray<Person>;
  readonly teams?: ReadonlyArray<Group>;
  readonly organization: Organization;
}

export const personId = (login: string) => `gh-${login.toLowerCase()}`;
const organizationId = (owner: string) => `gh-${owner.toLowerCase()}`;

const text = (url: string, value: string | undefined): Array<Extension> =>
  value === undefined ? [] : [{ url, valueString: value }];

const teamId = (slug: string) => `gh-${slug.toLowerCase().replace("/", "-")}`;

const personRef = (login: string): Reference => ({
  reference: `Person/${personId(login)}`,
  type: "Person",
  identifier: { system: GITHUB_SYSTEM, value: login },
  display: login,
});

const teamRef = (slug: string): Reference => ({
  reference: `Group/${teamId(slug)}`,
  type: "Group",
  identifier: { system: GITHUB_SYSTEM, value: slug },
  display: slug,
});

const organizationRef = (owner: string): Reference => ({
  reference: `Organization/${organizationId(owner)}`,
  type: "Organization",
  identifier: { system: GITHUB_SYSTEM, value: owner },
  display: owner,
});

const agentType = (code: string) => ({
  coding: [{ system: AGENT_CODE_SYSTEM, code }],
});

const person = (login: string): Person => ({
  resourceType: "Person",
  id: personId(login),
  identifier: [{ system: GITHUB_SYSTEM, value: login }],
  name: [{ text: login }],
});

const team = (slug: string): Group => ({
  resourceType: "Group",
  id: teamId(slug),
  identifier: [{ system: GITHUB_SYSTEM, value: slug }],
  type: "person",
  actual: true,
  name: slug,
});

const TEAM = /(?:^|[^\w-])@([a-z\d][a-z\d-]*\/[\w.-]+)/gi;
const PERSON = /(?:^|[^\w-])@([a-z\d][a-z\d-]*)(?![a-z\d-]|\/\w)/gi;

const unique = (values: Iterable<string>) => [
  ...new Set([...values].map((v) => v.toLowerCase())),
];

const teamsIn = (value: string) =>
  unique([...value.matchAll(TEAM)].map((m) => m[1]));
const peopleIn = (value: string) =>
  unique([...value.matchAll(PERSON)].map((m) => m[1]));

/** The resources a statement note is stored as. */
export const toResources = (note: OrgNote): StatementResources => {
  const kind = note.kind as StatementKind;
  const org = organizationRef(note.owner);
  const lifecycle = note.status === "active" ? "active" : "proposed";
  const mentioned = kind === "owner" ? peopleIn(note.text) : [];
  const teams = kind === "owner" ? teamsIn(note.text) : [];
  const parties: Array<Reference> = [
    ...mentioned.map(personRef),
    ...teams.map(teamRef),
  ];

  const extension: Array<Extension> = [
    ...text(EXTENSION.subject, note.subject),
    ...text(EXTENSION.repository, note.repository),
    ...(kind === "goal" ? [] : text(EXTENSION.text, note.text)),
    ...(kind === "goal" ? [] : text(EXTENSION.status, note.status)),
    ...text(EXTENSION.supersedes, note.supersedes),
    ...text(EXTENSION.link, note.link),
    ...text(EXTENSION.lastRef, note.lastRef),
    { url: EXTENSION.count, valueInteger: note.count },
    ...text(EXTENSION.createdAt, note.createdAt),
    ...text(EXTENSION.lastSeenAt, note.lastSeenAt),
    ...(kind === "owner"
      ? [
          ...parties.map((valueReference) => ({
            url: EXTENSION.party,
            valueReference,
          })),
          ...text(EXTENSION.scope, note.subject),
          ...text(
            EXTENSION.role,
            /\b(approv\w*|review\w*)\b/i.test(note.text) ? "approver" : "owner",
          ),
        ]
      : []),
  ];

  let statement: StatementResources["statement"];
  switch (kind) {
    case "goal":
      statement = {
        resourceType: "Goal",
        id: note.id,
        lifecycleStatus: lifecycle,
        description: { text: note.text },
        subject: org,
        ...(note.by ? { expressedBy: personRef(note.by) } : {}),
        extension,
      };
      break;
    default:
      statement = {
        resourceType: "Basic",
        id: note.id,
        code: { coding: [{ system: STATEMENT_CODE_SYSTEM, code: kind }] },
        subject: org,
        created: note.createdAt,
        ...(note.by ? { author: personRef(note.by) } : {}),
        extension,
      };
  }

  const agent: Array<Provenance_Agent> = [
    {
      type: agentType("author"),
      who: note.by ? personRef(note.by) : org,
    },
    ...(note.source === "kado" || note.source === "agent"
      ? [
          {
            type: agentType("assembler"),
            who: {
              type: "Organization",
              identifier: { system: KADO_BASE, value: "kado" },
              display: "Kado",
            },
          },
        ]
      : []),
  ];
  const provenance: Provenance = {
    resourceType: "Provenance",
    id: `${note.id}-provenance`,
    target: [
      {
        reference: `${statement.resourceType}/${note.id}`,
        type: statement.resourceType,
      },
    ],
    recorded: note.createdAt,
    activity: { coding: [{ system: SOURCE_CODE_SYSTEM, code: note.source }] },
    agent,
    ...(note.said
      ? { entity: [{ role: "source", what: { reference: note.said } }] }
      : {}),
    ...(note.run ? { extension: text(EXTENSION.run, note.run) } : {}),
  };

  const logins = unique([...(note.by ? [note.by] : []), ...mentioned]);
  const resources: StatementResources = {
    statement,
    provenance,
    people: logins.map(person),
    teams: teams.map(team),
    organization: {
      resourceType: "Organization",
      id: organizationId(note.owner),
      identifier: [{ system: GITHUB_SYSTEM, value: note.owner }],
      name: note.owner,
    },
  };
  return validate(resources);
};

const SCHEMAS = {
  Goal: goalSchema,
  Basic: basicSchema,
} as const;

interface ResourcesInput {
  readonly statement?: { readonly resourceType?: string };
}

/** Checks a statement's resources against the OHIR schemas. */
export const validate = (
  resources: ResourcesInput | undefined,
): StatementResources => {
  const found = resources as Partial<StatementResources> | undefined;
  const type = found?.statement?.resourceType as keyof typeof SCHEMAS;
  const schema = SCHEMAS[type];
  if (!schema) {
    throw new CoordinatorError("bad_request", "not a statement resource");
  }
  try {
    schema.parse(found!.statement);
    provenanceSchema.parse(found!.provenance);
    organizationSchema.parse(found!.organization);
    for (const one of found!.people ?? []) personSchema.parse(one);
    for (const one of found!.teams ?? []) groupSchema.parse(one);
  } catch (error) {
    throw new CoordinatorError(
      "bad_request",
      `invalid statement resources: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return found as StatementResources;
};

/** The extension at `url`. */
const read = (extension: ReadonlyArray<Extension> | undefined, url: string) =>
  extension?.find((e) => e.url === url);

/**
 * The note a statement's resources describe. Who said it, where, which run
 * and whether it's a person's or Kado's come from the Provenance.
 */
export const fromResources = (resources: StatementResources): OrgNote => {
  const { statement, provenance, organization } = resources;
  const extension = statement.extension;
  const str = (url: string) => read(extension, url)?.valueString;
  const kind: OrgNote["kind"] =
    statement.resourceType === "Goal"
      ? "goal"
      : (statement.code.coding?.[0]?.code as OrgNote["kind"]);
  const author = provenance.agent.find(
    (a) => a.type?.coding?.[0]?.code === "author",
  )?.who;
  const by = author?.type === "Person" ? author.identifier?.value : undefined;
  const source = provenance.activity?.coding?.[0]?.code as OrgNote["source"];
  const said = provenance.entity?.find((e) => e.role === "source")?.what
    .reference;
  const run = read(provenance.extension, EXTENSION.run)?.valueString;
  const repository = str(EXTENSION.repository);
  const supersedes = str(EXTENSION.supersedes);
  const link = str(EXTENSION.link);
  const lastRef = str(EXTENSION.lastRef);
  return {
    id: statement.id!,
    owner: organization.identifier![0].value!,
    kind,
    subject: str(EXTENSION.subject)!,
    ...(repository ? { repository } : {}),
    text:
      statement.resourceType === "Goal"
        ? (statement.description?.text ?? str(EXTENSION.text)!)
        : str(EXTENSION.text)!,
    source,
    status:
      (statement.resourceType === "Goal"
        ? statement.lifecycleStatus
        : str(EXTENSION.status)) === "proposed"
        ? "proposed"
        : "active",
    ...(by ? { by } : {}),
    ...(said ? { said } : {}),
    ...(run ? { run } : {}),
    ...(supersedes ? { supersedes } : {}),
    count: read(extension, EXTENSION.count)?.valueInteger ?? 1,
    ...(link ? { link } : {}),
    ...(lastRef ? { lastRef } : {}),
    createdAt: str(EXTENSION.createdAt)!,
    lastSeenAt: str(EXTENSION.lastSeenAt)!,
  };
};

/** The same statement's resources, kept by another owner. */
export const withOwner = (
  resources: StatementResources,
  owner: string,
): StatementResources => toResources({ ...fromResources(resources), owner });
