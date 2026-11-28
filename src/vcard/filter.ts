/**
 * addressbook-query filters (RFC 6352 §10.5): parsing the XML into a plain structure and evaluating it
 * against the properties of one card. Evaluation works on `parseCardProperties` output, so groups are
 * already stripped and text values unescaped (N and ADR are matched as whole values).
 */
import { NS, type XmlElement } from "../dav/xml";
import { parseCardProperties, type CardProperty } from "./card";

export class CardFilterError extends Error {
  constructor(
    message: string,
    readonly precondition: "supported-filter" | "supported-collation" | "valid-filter",
  ) {
    super(message);
    this.name = "CardFilterError";
  }
}

export type Collation = "i;unicode-casemap" | "i;ascii-casemap" | "i;octet";
export type MatchType = "equals" | "contains" | "starts-with" | "ends-with";

export interface TextMatch {
  value: string;
  collation: Collation;
  matchType: MatchType;
  negate: boolean;
}

export interface ParamFilter {
  name: string;
  isNotDefined: boolean;
  textMatch?: TextMatch;
}

export interface PropFilter {
  name: string;
  test: "anyof" | "allof";
  isNotDefined: boolean;
  textMatches: TextMatch[];
  paramFilters: ParamFilter[];
}

export interface CardFilter {
  test: "anyof" | "allof";
  props: PropFilter[];
}

const COLLATIONS: readonly string[] = ["i;unicode-casemap", "i;ascii-casemap", "i;octet"];
const MATCH_TYPES: readonly string[] = ["equals", "contains", "starts-with", "ends-with"];
/** Binary properties are not parsed unless a filter names them. */
const BINARY = new Set(["PHOTO", "LOGO", "SOUND", "KEY"]);

const unsupported = (message: string) => new CardFilterError(message, "supported-filter");

function testOf(e: XmlElement): "anyof" | "allof" {
  const t = (e.attrs.test ?? "anyof").trim().toLowerCase();
  if (t !== "anyof" && t !== "allof") throw unsupported(`unsupported test "${t}"`);
  return t;
}

function parseTextMatch(e: XmlElement): TextMatch {
  const collation = (e.attrs.collation ?? "i;unicode-casemap").trim();
  if (!COLLATIONS.includes(collation)) throw new CardFilterError(`unsupported collation "${collation}"`, "supported-collation");
  const matchType = (e.attrs["match-type"] ?? "contains").trim().toLowerCase();
  if (!MATCH_TYPES.includes(matchType)) throw unsupported(`unsupported match-type "${matchType}"`);
  const negate = (e.attrs["negate-condition"] ?? "no").trim().toLowerCase();
  if (negate !== "yes" && negate !== "no") throw unsupported(`invalid negate-condition "${negate}"`);
  if (e.children.length > 0) throw unsupported("text-match takes text only");
  return { value: e.text, collation: collation as Collation, matchType: matchType as MatchType, negate: negate === "yes" };
}

function parseParamFilter(e: XmlElement): ParamFilter {
  const name = e.attrs.name?.trim().toUpperCase();
  if (!name) throw unsupported("param-filter needs a name");
  let isNotDefined = false;
  let textMatch: TextMatch | undefined;
  for (const c of e.children) {
    if (c.ns !== NS.CARDDAV) throw unsupported(`unsupported element ${c.name}`);
    if (c.name === "is-not-defined" && !isNotDefined) isNotDefined = true;
    else if (c.name === "text-match" && !textMatch) textMatch = parseTextMatch(c);
    else throw unsupported(`unsupported element ${c.name} in param-filter`);
  }
  if (isNotDefined && textMatch) throw unsupported("param-filter takes is-not-defined or text-match, not both");
  return { name, isNotDefined, textMatch };
}

function parsePropFilter(e: XmlElement): PropFilter {
  const name = e.attrs.name?.trim().toUpperCase();
  if (!name) throw unsupported("prop-filter needs a name");
  const f: PropFilter = { name, test: testOf(e), isNotDefined: false, textMatches: [], paramFilters: [] };
  for (const c of e.children) {
    if (c.ns !== NS.CARDDAV) throw unsupported(`unsupported element ${c.name}`);
    if (c.name === "is-not-defined" && !f.isNotDefined) f.isNotDefined = true;
    else if (c.name === "text-match") f.textMatches.push(parseTextMatch(c));
    else if (c.name === "param-filter") f.paramFilters.push(parseParamFilter(c));
    else throw unsupported(`unsupported element ${c.name} in prop-filter`);
  }
  if (f.isNotDefined && (f.textMatches.length > 0 || f.paramFilters.length > 0)) {
    throw unsupported("prop-filter takes is-not-defined or conditions, not both");
  }
  return f;
}

/** The `filter` element of an addressbook-query. A missing one, or an element or value outside RFC 6352 §10.5, is refused. */
export function parseCardFilter(el: XmlElement | undefined): CardFilter {
  if (!el) throw unsupported("addressbook-query needs a filter");
  const props: PropFilter[] = [];
  for (const c of el.children) {
    if (c.ns !== NS.CARDDAV || c.name !== "prop-filter") throw unsupported(`unsupported element ${c.name} in filter`);
    props.push(parsePropFilter(c));
  }
  return { test: testOf(el), props };
}

/** Names of binary properties a filter refers to, which must be parsed for it to be evaluated. */
export function binaryNamesIn(f: CardFilter): Set<string> {
  return new Set(f.props.map((p) => p.name).filter((n) => BINARY.has(n)));
}

/** Skip predicate for `parseCardProperties`: binary properties are skipped unless the filter names them. */
export function skipFor(f: CardFilter): (name: string) => boolean {
  const named = binaryNamesIn(f);
  return (n) => BINARY.has(n) && !named.has(n);
}

/** RFC 5051 i;unicode-casemap approximated by NFKD folding (D-027); i;ascii-casemap folds A-Z only; i;octet is exact. */
export function fold(s: string, collation: Collation): string {
  if (collation === "i;octet") return s;
  if (collation === "i;ascii-casemap") return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
  return s.normalize("NFKD").toLowerCase().normalize("NFKD");
}

function textMatches(m: TextMatch, value: string): boolean {
  const v = fold(value, m.collation);
  const needle = fold(m.value, m.collation);
  const hit =
    m.matchType === "equals" ? v === needle : m.matchType === "contains" ? v.includes(needle) : m.matchType === "starts-with" ? v.startsWith(needle) : v.endsWith(needle);
  return hit !== m.negate;
}

function paramMatches(pf: ParamFilter, prop: CardProperty): boolean {
  const values = prop.params.get(pf.name);
  if (pf.isNotDefined) return values === undefined;
  if (values === undefined) return false;
  return pf.textMatch ? values.some((v) => textMatches(pf.textMatch!, v)) : true;
}

function propMatches(pf: PropFilter, props: CardProperty[]): boolean {
  const instances = props.filter((p) => p.name === pf.name);
  if (pf.isNotDefined) return instances.length === 0;
  if (instances.length === 0) return false;
  const conditions: ((p: CardProperty) => boolean)[] = [];
  for (const m of pf.textMatches) conditions.push((p) => textMatches(m, p.value));
  for (const q of pf.paramFilters) conditions.push((p) => paramMatches(q, p));
  if (conditions.length === 0) return true;
  // a property can occur several times; one occurrence that satisfies the conditions is enough
  return instances.some((p) => (pf.test === "allof" ? conditions.every((c) => c(p)) : conditions.some((c) => c(p))));
}

/**
 * Whether the card text satisfies the filter. A card that cannot be evaluated is included and logged, as
 * calendar-query does (D-020): a false positive costs the client a download, a false negative hides a contact.
 * `match` is the evaluator, replaceable so a test can make it fail.
 */
export function evaluateCard(
  f: CardFilter,
  text: string,
  name: string,
  match: (f: CardFilter, props: CardProperty[]) => boolean = cardMatches,
): boolean {
  if (f.props.length === 0) return true;
  try {
    return match(f, parseCardProperties(text, skipFor(f)));
  } catch (e) {
    console.error(`addressbook-query: could not evaluate ${name}; including it`, e);
    return true;
  }
}

/** Whether a card with these properties satisfies the filter. A filter with no prop-filters matches every card. */
export function cardMatches(f: CardFilter, props: CardProperty[]): boolean {
  if (f.props.length === 0) return true;
  return f.test === "allof" ? f.props.every((p) => propMatches(p, props)) : f.props.some((p) => propMatches(p, props));
}
