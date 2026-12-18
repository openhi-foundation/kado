import {
  Login,
  MAX_NOTE_TEXT,
  OMP_PROTOCOL_VERSION,
  OmpMemory,
  RepoName,
  type NoteKind,
  type OmpProvenance,
  type OrgNote,
} from "@kado/protocol";
import { sha256 } from "./ids";
import { textValue } from "./text";

/**
 * Kado's notes as Open Memory Protocol objects, and back. The DynamoDB rows
 * stay as they are; this is the translation at the edge.
 */

export const OMP_MEDIA_TYPE = "text/plain";

/** What an import may make of a memory that isn't Kado's own. */
const IMPORTED_KINDS: ReadonlySet<NoteKind> = new Set<NoteKind>([
  "person",
  "area",
  "flaky",
  "testing",
]);

/** A lowercase UUID (version 5 layout) from a hash, stable for one note. */
export const ompIdentifier = (owner: string, id: string): string => {
  const h = sha256(`kado-note\n${owner.toLowerCase()}\n${id}`);
  const variant = "89ab"[parseInt(h[16], 16) % 4];
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/** The id an imported memory is stored under: once per origin, identifier and version. */
export const importedId = (
  origin: string,
  identifier: string,
  version: string | number | undefined,
): string =>
  `imp_${sha256(`${origin}\n${identifier}\n${version === undefined ? "" : String(version)}`).slice(0, 20)}`;

/** The key of a tombstone: exact strings, no case folding. */
export const tombstoneId = (origin: string, identifier: string): string =>
  sha256(`${origin}\n${identifier}`).slice(0, 32);

/** The draft's checksum: the fields, each then a newline, then the body. */
export const ompChecksum = (
  m: Pick<
    OmpMemory,
    | "identifier"
    | "version"
    | "created_at"
    | "updated_at"
    | "media_type"
    | "body"
  >,
): string =>
  `sha256:${sha256(
    [
      m.identifier,
      ...(m.version !== undefined ? [String(m.version)] : []),
      m.created_at,
      ...(m.updated_at !== undefined ? [m.updated_at] : []),
      m.media_type,
    ]
      .map((part) => `${part}\n`)
      .join("") + m.body,
  )}`;

const CREDENTIALS: ReadonlyArray<RegExp> = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bkwt_[\w.-]{10,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/i,
  /\b(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)\b\s*[:=]\s*\S{4,}/i,
];

/** Whether text looks like a credential, which is never exported or imported. */
export const looksLikeCredential = (text: string): boolean =>
  CREDENTIALS.some((p) => p.test(text));

/** One note as an OMP memory object, scoped to its organization and repository. */
export const noteToOmp = (note: OrgNote): OmpMemory => {
  const identifier = note.originId ?? ompIdentifier(note.owner, note.id);
  // An imported memory keeps the version it came with (or none), so its
  // checksum is the one it arrived with.
  const version = note.origin
    ? note.originVersion
    : note.source === "learned" || note.kind === "digest"
      ? note.count
      : 1;
  const body = note.text || `${note.kind}: ${note.subject}`;
  const fields = {
    identifier,
    ...(version !== undefined ? { version } : {}),
    created_at: note.createdAt,
    updated_at: note.lastSeenAt,
    media_type: OMP_MEDIA_TYPE,
    body,
  };
  const checksum = ompChecksum(fields);
  const provenance: Array<OmpProvenance> = [
    ...(note.originProvenance ?? []).map((p) => p as OmpProvenance),
  ];
  if (note.origin) {
    provenance.push({
      id: note.origin,
      kind: "system",
      contribution: "imported",
      ...(note.importedAt ? { at: note.importedAt } : {}),
    });
  } else if (note.source === "operator") {
    provenance.push({
      id: "operator",
      kind: "human",
      contribution: "wrote",
      at: note.createdAt,
    });
  } else if (note.source === "learned") {
    provenance.push({
      id: "kado",
      kind: "system",
      contribution: "learned",
      at: note.createdAt,
    });
  } else {
    provenance.push({
      id: note.run ?? "agent",
      kind: "agent",
      contribution: note.source === "kado" ? "wrote" : "proposed",
      at: note.createdAt,
    });
  }
  if (note.by) {
    provenance.push({
      id: note.by,
      kind: "human",
      contribution: "said",
      ...(note.said ? { name: note.said } : {}),
    });
  }
  if (note.acceptedBy) {
    provenance.push({
      id: note.acceptedBy,
      kind: "human",
      contribution: "accepted",
      accountable: true,
      ...(note.acceptedAt ? { at: note.acceptedAt } : {}),
    });
  }
  return {
    ...fields,
    rev: checksum.slice("sha256:".length, "sha256:".length + 16),
    protocol_version: OMP_PROTOCOL_VERSION,
    scope: [
      `org:${note.owner}`,
      ...(note.repository ? [`repo:${note.owner}/${note.repository}`] : []),
    ],
    checksum,
    provenance,
    kado: {
      id: note.id,
      kind: note.kind,
      subject: note.subject,
      ...(note.repository ? { repository: note.repository } : {}),
      source: note.source,
      status: note.status,
      ...(note.role ? { role: note.role } : {}),
      ...(note.by ? { by: note.by } : {}),
      ...(note.said ? { said: note.said } : {}),
      ...(note.run ? { run: note.run } : {}),
      ...(note.supersedes ? { supersedes: note.supersedes } : {}),
      count: note.count,
      ...(note.link ? { link: note.link } : {}),
      ...(note.coveredUntil ? { coveredUntil: note.coveredUntil } : {}),
      ...(note.origin ? { origin: note.origin } : {}),
      ...(note.originChecksum ? { originChecksum: note.originChecksum } : {}),
    },
  };
};

/** What an import makes of one memory: a proposal's fields, or why not. */
export type ImportPlan =
  | { readonly reject: string }
  | {
      readonly kind: NoteKind;
      readonly subject: string;
      readonly repository?: string;
      readonly text: string;
      readonly version?: string | number;
      /** How it was changed to fit, if it was. */
      readonly changes: ReadonlyArray<string>;
      readonly provenance: ReadonlyArray<Record<string, unknown>>;
      readonly checksum?: string;
      readonly memory: OmpMemory;
    };

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

/** Decide what to make of one incoming memory. Its text is data, kept as is. */
export const planImport = (raw: unknown): ImportPlan => {
  const parsed = OmpMemory.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      reject: `not a memory object: ${issue?.path.join(".") || "value"} ${issue?.message ?? "is invalid"}`,
    };
  }
  const m = parsed.data;
  if (!m.identifier.trim()) return { reject: "no identifier" };
  if (m.stub) return { reject: "a stub: only the full memory is imported" };
  if (m.body_encoding) {
    return { reject: `body encoding ${m.body_encoding} isn't supported` };
  }
  if (!/^text\/[\w.+-]+(?:\s*;.*)?$/i.test(m.media_type)) {
    return { reject: `media type ${m.media_type} isn't supported (text only)` };
  }
  if (m.checksum?.startsWith("sha256:") && m.checksum !== ompChecksum(m)) {
    return { reject: "the checksum doesn't match the memory" };
  }
  if (
    looksLikeCredential(m.body) ||
    looksLikeCredential(textValue.parse(m.kado?.subject ?? ""))
  ) {
    return {
      reject: "looks like a credential; credentials are never imported",
    };
  }
  const changes: Array<string> = [];
  const hint = str(m.kado?.kind);
  let kind: NoteKind = "area";
  if (hint && IMPORTED_KINDS.has(hint as NoteKind)) {
    kind = hint as NoteKind;
  } else if (hint) {
    changes.push(
      `kind ${hint} imported as area: only a person's own statement, citing where they said it, can be a goal, constraint, decision or owner`,
    );
  } else {
    changes.push("no Kado kind; imported as area");
  }
  let subject = str(m.kado?.subject);
  if (!subject) {
    subject = `imported-${m.identifier.slice(0, 8)}`;
    changes.push("no subject; one was made from the identifier");
  }
  if (kind === "person") {
    subject = subject.replace(/^@/, "");
    if (!Login.safeParse(subject).success) {
      kind = "area";
      changes.push("subject isn't a GitHub login; imported as area");
    }
  }
  if (subject.length > 200) {
    subject = subject.slice(0, 200);
    changes.push("subject shortened to 200 characters");
  }
  let repository = str(m.kado?.repository);
  if (!repository) {
    const scoped = (m.scope ?? [])
      .find((s) => s.startsWith("repo:"))
      ?.slice("repo:".length);
    repository = scoped?.split("/").pop();
  }
  if (repository && !RepoName.safeParse(repository).success) {
    repository = undefined;
    changes.push(
      "repository name isn't valid; imported for the whole organization",
    );
  }
  let text = m.body;
  if (!text.trim()) return { reject: "empty body" };
  if (Number.isNaN(Date.parse(m.created_at))) {
    return { reject: "created_at isn't a timestamp" };
  }
  if (text.length > MAX_NOTE_TEXT) {
    text = text.slice(0, MAX_NOTE_TEXT);
    changes.push(`text cut to ${MAX_NOTE_TEXT} characters`);
  }
  return {
    kind,
    subject,
    ...(repository ? { repository } : {}),
    text,
    ...(m.version !== undefined ? { version: m.version } : {}),
    changes,
    provenance: (m.provenance ?? []).slice(0, 20),
    ...(m.checksum ? { checksum: m.checksum } : {}),
    memory: m,
  };
};
