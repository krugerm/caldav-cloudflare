import { pathOf } from "./href";

/** Raised by `parseIf` for a header that doesn't follow RFC 4918 §10.4; callers answer 400. */
export class IfSyntaxError extends Error {}

/** One condition: an entity tag (quoted wire form, `W/` kept) or a state token, optionally negated. */
export type IfCondition = { not: boolean; etag?: string; token?: string };

/**
 * The lists of an If header, in order. `resource` is the decoded path of the
 * tag the list sits under, null for an untagged list, and "" for a tag naming
 * another origin (no path matches it).
 */
export type IfList = { resource: string | null; conditions: IfCondition[] }[];

const WS = /\s*/y;
const TOKEN = /<([^<>]*)>/y;
const ETAG = /\[\s*((?:W\/)?"[^"]*")\s*\]/y;
const NOT = /not(?![^\s<\[])/iy;

function at(re: RegExp, s: string, pos: number): RegExpExecArray | null {
  re.lastIndex = pos;
  return re.exec(s);
}

/** Parse an If header (RFC 4918 §10.4): tagged lists `<resource> (...)` and untagged lists `(...)`. */
export function parseIf(header: string, base: string): IfList {
  const out: IfList = [];
  let pos = 0;
  let resource: string | null = null;
  const skip = () => {
    pos += at(WS, header, pos)![0].length;
  };
  skip();
  if (pos >= header.length) throw new IfSyntaxError("empty If header");
  while (pos < header.length) {
    const c = header[pos];
    if (c === "<") {
      const m = at(TOKEN, header, pos);
      if (!m || m[1] === "") throw new IfSyntaxError("bad resource tag in If header");
      resource = pathOf(m[1]!, base) ?? "";
      pos += m[0].length;
      skip();
      if (header[pos] !== "(") throw new IfSyntaxError("resource tag without a list in If header");
    } else if (c === "(") {
      pos++;
      skip();
      const conditions: IfCondition[] = [];
      while (header[pos] !== ")") {
        if (pos >= header.length) throw new IfSyntaxError("unterminated list in If header");
        let not = false;
        const n = at(NOT, header, pos);
        if (n) {
          not = true;
          pos += n[0].length;
          skip();
        }
        const t = at(TOKEN, header, pos);
        if (t) {
          if (t[1] === "") throw new IfSyntaxError("empty state token in If header");
          conditions.push({ not, token: t[1]! });
          pos += t[0].length;
        } else {
          const e = at(ETAG, header, pos);
          if (!e) throw new IfSyntaxError("bad condition in If header");
          conditions.push({ not, etag: e[1]! });
          pos += e[0].length;
        }
        skip();
      }
      if (conditions.length === 0) throw new IfSyntaxError("empty list in If header");
      pos++;
      out.push({ resource, conditions });
    } else {
      throw new IfSyntaxError(`unexpected character at ${pos} in If header`);
    }
    skip();
  }
  return out;
}

const trimSlash = (p: string) => (p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p);

/**
 * True when any list holds (OR), a list holding when all its conditions do
 * (AND). Untagged lists apply to `requestPath`. No locks exist, so a state
 * token is never current and `Not <token>` always holds. If-header etags
 * compare strongly: a weak tag never equals anything. A list whose resource
 * tag names another origin (`resource: ""`) never holds, `Not` conditions
 * included.
 *
 * `etagOf` receives decoded paths with a single trailing `/` removed (the
 * root `/` stays); the caller must map them to its own resources and
 * normalise anything else, such as case or duplicate slashes.
 */
export function evaluateIf(list: IfList, requestPath: string, etagOf: (path: string) => string | null): boolean {
  return list.some(({ resource, conditions }) => {
    if (resource === "") return false;
    const path = trimSlash(resource ?? requestPath);
    return conditions.every((c) => {
      let holds = false;
      if (c.etag !== undefined) {
        const current = etagOf(path);
        holds = current !== null && !c.etag.startsWith("W/") && !current.startsWith("W/") && c.etag === current;
      }
      return c.not ? !holds : holds;
    });
  });
}

const tagsOf = (h: string) => h.split(",").map((s) => s.trim()).filter(Boolean);
const opaque = (tag: string) => tag.replace(/^W\//, "");

/**
 * If-Match (RFC 9110 §13.1.1), strong comparison. `etag` is the current
 * quoted tag, null when the resource doesn't exist. An absent header holds.
 */
export function ifMatch(header: string | null, etag: string | null): boolean {
  if (header === null) return true;
  if (etag === null) return false;
  const tags = tagsOf(header);
  return tags.includes("*") || tags.some((t) => !t.startsWith("W/") && t === etag);
}

/** If-None-Match (RFC 9110 §13.1.2) uses weak comparison (`W/` ignored), unlike If-Match and the If header, which are strong; `*` holds only for a missing resource. An absent header holds. */
export function ifNoneMatch(header: string | null, etag: string | null): boolean {
  if (header === null || etag === null) return true;
  const tags = tagsOf(header);
  return !(tags.includes("*") || tags.some((t) => opaque(t) === opaque(etag)));
}
