/**
 * Line-level vCard (RFC 6350, RFC 2426) validation and parsing. Cards are validated and queried without a
 * full vCard library so PUT and queries never decode photo data (D-024). Nothing here rewrites a card;
 * callers store the body as sent.
 */

export class InvalidCard extends Error {
  constructor(
    message: string,
    readonly precondition: "valid-address-data" | "no-uid-conflict",
  ) {
    super(message);
    this.name = "InvalidCard";
  }
}

export interface CardIndex {
  uid: string;
  version: "3.0" | "4.0";
  component: "VCARD";
}

export interface CardProperty {
  group: string | null;
  name: string;
  params: Map<string, string[]>;
  value: string;
}

const MAX_UID_BYTES = 1024;
const DEFAULT_SKIP = new Set(["PHOTO", "LOGO", "SOUND", "KEY"]);
const encoder = new TextEncoder();

/** Content lines with folds removed and a leading BOM dropped. Empty lines are kept (callers decide). */
function unfold(text: string): string[] {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return body.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
}

/** Index of the first `:` outside double quotes, or -1. */
function valueStart(line: string): number {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') quoted = !quoted;
    else if (c === ":" && !quoted) return i;
  }
  return -1;
}

/** Group (upper-cased, or null) and upper-cased name from the text before the first `;` or `:`. */
function splitName(head: string): { group: string | null; name: string } {
  const dot = head.indexOf(".");
  if (dot < 0) return { group: null, name: head.trim().toUpperCase() };
  return { group: head.slice(0, dot).toUpperCase(), name: head.slice(dot + 1).trim().toUpperCase() };
}

function nameOf(line: string): { group: string | null; name: string } | null {
  const colon = line.indexOf(":");
  if (colon < 0) return null;
  const semi = line.indexOf(";");
  return splitName(line.slice(0, semi >= 0 && semi < colon ? semi : colon));
}

function splitOutsideQuotes(s: string, sep: string): string[] {
  const parts: string[] = [];
  let quoted = false;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"') quoted = !quoted;
    else if (c === sep && !quoted) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

function paramValues(raw: string): string[] {
  return splitOutsideQuotes(raw, ",").map((v) => (v.length >= 2 && v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v));
}

/** RFC 6350 §3.4 text escapes. An unknown escape keeps its backslash (clients produce them). */
function unescapeText(value: string): string {
  if (!value.includes("\\")) return value;
  return value.replace(/\\([\\,;nN])/g, (_m, c: string) => (c === "n" || c === "N" ? "\n" : c));
}

function invalid(message: string): never {
  throw new InvalidCard(message, "valid-address-data");
}

/** Validate a card and return what the store indexes: exactly one VCARD, version 3.0 or 4.0, a UID of at most 1024 bytes. */
export function indexCard(text: string): CardIndex {
  let state: "before" | "inside" | "after" = "before";
  let version: string | null = null;
  let uid: string | null = null;

  for (const line of unfold(text)) {
    if (state !== "inside" && line.trim() === "") continue;
    const parsed = nameOf(line);
    if (state === "before") {
      if (parsed?.name !== "BEGIN" || parsed.group !== null || line.slice(line.indexOf(":") + 1).trim().toUpperCase() !== "VCARD") {
        invalid("Content before BEGIN:VCARD");
      }
      state = "inside";
      continue;
    }
    if (state === "after") invalid("More than one vCard or content after END:VCARD");
    if (line === "" || parsed === null) continue;
    const value = line.slice(valueStart(line) + 1);
    if (parsed.name === "BEGIN" && value.trim().toUpperCase() === "VCARD") invalid("More than one vCard");
    if (parsed.name === "END" && value.trim().toUpperCase() === "VCARD") {
      state = "after";
    } else if (parsed.name === "VERSION" && version === null) {
      version = value.trim();
    } else if (parsed.name === "UID" && uid === null) {
      uid = value;
    }
  }

  if (state === "before") invalid("No BEGIN:VCARD");
  if (state === "inside") invalid("No END:VCARD");
  if (version !== "3.0" && version !== "4.0") invalid("VERSION must be 3.0 or 4.0");
  if (uid === null || uid.trim() === "") invalid("UID is required");
  if (encoder.encode(uid).length > MAX_UID_BYTES) invalid(`UID is longer than ${MAX_UID_BYTES} bytes`);
  return { uid, version, component: "VCARD" };
}

/**
 * Every property of the card (BEGIN and END included) with its group, upper-cased name, parameters and
 * text-unescaped value. Properties for which `skip(name)` is true are neither unescaped nor returned;
 * the default skips the binary properties PHOTO, LOGO, SOUND and KEY.
 */
export function parseCardProperties(text: string, skip: (name: string) => boolean = (n) => DEFAULT_SKIP.has(n)): CardProperty[] {
  const props: CardProperty[] = [];
  for (const line of unfold(text)) {
    if (line === "") continue;
    const colon = valueStart(line);
    if (colon < 0) continue;
    const [head = "", ...rawParams] = splitOutsideQuotes(line.slice(0, colon), ";");
    const { group, name } = splitName(head);
    if (name === "" || skip(name)) continue;
    const params = new Map<string, string[]>();
    for (const raw of rawParams) {
      if (raw === "") continue;
      const eq = raw.indexOf("=");
      // vCard 2.1 style bare parameter (TEL;CELL:) is a TYPE.
      const key = eq < 0 ? "TYPE" : raw.slice(0, eq).trim().toUpperCase();
      const values = paramValues(eq < 0 ? raw : raw.slice(eq + 1));
      params.set(key, [...(params.get(key) ?? []), ...values]);
    }
    const raw = line.slice(colon + 1);
    const binary = (params.get("ENCODING") ?? []).some((e) => /^(b|base64)$/i.test(e));
    props.push({ group, name, params, value: binary ? raw : unescapeText(raw) });
  }
  return props;
}
