import { scanOutbound } from "@kado/protocol";
import { textValue } from "../../text";
import { holdUnlessAllowed, runSecrets } from "./allowance";
import type { Fields } from "./fields";
import { postedText, textParts } from "./fields";

const FILE_PATH = /^\/repos\/[^/]+\/[^/]+\/(git\/(trees|blobs)|contents)(\/|$)/;

const COMMIT_PATH = /^\/repos\/[^/]+\/[^/]+\/git\/commits$/;

const REF_PATH = /^\/repos\/[^/]+\/[^/]+\/git\/refs(\/(.+))?$/;

/** Every path a Git Data tree or contents request names, deleted ones too. */
const pathsOf = (path: string, body: Fields): Array<string> => {
  if (/\/git\/trees/.test(path) && Array.isArray(body.tree)) {
    return body.tree.flatMap((entry: Fields) => textParts([entry.path]));
  }

  const name = /\/contents\/(.+)$/.exec(path)?.[1];

  return name ? [decodeURIComponent(name)] : [];
};

/** Each committed file's text in a Git Data or contents request. */
const filesOf = (path: string, body: Fields): Array<[string, string]> => {
  if (/\/git\/trees/.test(path) && Array.isArray(body.tree)) {
    return body.tree.flatMap((entry: Fields): Array<[string, string]> => {
      const content = postedText.safeParse(entry.content).data;

      return content === undefined
        ? []
        : [[textValue.parse(entry.path ?? "a file"), content]];
    });
  }

  return contentsFile(path, body);
};

const contentsFile = (path: string, body: Fields): Array<[string, string]> => {
  const content = postedText.safeParse(body.content).data;

  if (!content) {
    return [];
  }

  const text =
    body.encoding === "utf-8"
      ? content
      : Buffer.from(content, "base64").toString("utf8");

  const name = /\/contents\/(.+)$/.exec(path)?.[1] ?? "a file";

  return [[decodeURIComponent(name), text]];
};

const checkPublishText = (text: string, where: string, kind: "prose" | "url") =>
  holdUnlessAllowed(
    scanOutbound(text, { where: kind, secrets: runSecrets.getStore() }),
    where,
    text,
  );

const scanBranch = (ref: RegExpExecArray, fields: Fields) => {
  const name =
    postedText.safeParse(fields.ref).data ??
    (ref[2] ? decodeURIComponent(ref[2]) : "");

  if (name) {
    checkPublishText(name, "the branch name", "url");
  }
};

const scanFile = ([name, text]: [string, string]) => {
  // Files get only real secret shapes: hashes, lockfile integrity
  // strings and fixtures look like blobs. A test fixture may carry a
  // sample JWT or key.
  holdUnlessAllowed(
    scanOutbound(text, {
      where: "file",
      path: name,
      secrets: runSecrets.getStore(),
    }),
    name,
    text,
  );
};

const scanCommit = (fields: Fields) => {
  const message = postedText.safeParse(fields.message).data;

  if (message !== undefined) {
    checkPublishText(message, "the commit message", "prose");
  }
};

const scanFiles = (bare: string, fields: Fields) => {
  for (const name of pathsOf(bare, fields)) {
    checkPublishText(name, "a file path", "url");
  }

  filesOf(bare, fields).forEach(scanFile);
};

/**
 * What else a publish carries out besides file contents: the commit
 * message, the branch name and file paths. Each can hold a token as well
 * as a file can, and none can be swapped for a notice.
 */
export const scanPublish = (bare: string, method: string, fields: Fields) => {
  if (COMMIT_PATH.test(bare)) {
    scanCommit(fields);

    return true;
  }

  const ref = REF_PATH.exec(bare);

  if (ref) {
    if (["POST", "PATCH"].includes(method)) {
      scanBranch(ref, fields);
    }

    return true;
  }

  if (!FILE_PATH.test(bare)) {
    return false;
  }

  scanFiles(bare, fields);

  return true;
};
