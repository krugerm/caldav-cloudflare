import { pathOf } from "./href";
import { NS, XmlParseError, child, clark, type XmlElement } from "./xml";

export type PropfindRequest =
  | { kind: "prop"; keys: string[] }
  | { kind: "allprop"; include: string[] }
  | { kind: "propname" };

const propKeys = (prop: XmlElement | undefined): string[] => (prop?.children ?? []).map((p) => clark(p.ns, p.name));

/**
 * Read a PROPFIND body (RFC 4918 §9.1). An absent body means allprop. Throws
 * `XmlParseError` for a wrong root or a body that doesn't name exactly one of
 * prop, allprop and propname.
 */
export function parsePropfind(body: XmlElement | null): PropfindRequest {
  if (!body) return { kind: "allprop", include: [] };
  if (body.ns !== NS.DAV || body.name !== "propfind") throw new XmlParseError("expected DAV:propfind");
  const modes = ["prop", "propname", "allprop"].filter((m) => child(body, NS.DAV, m));
  if (modes.length > 1) throw new XmlParseError("propfind takes one of prop, allprop or propname");
  const prop = child(body, NS.DAV, "prop");
  if (prop) return { kind: "prop", keys: propKeys(prop) };
  if (child(body, NS.DAV, "propname")) return { kind: "propname" };
  if (child(body, NS.DAV, "allprop")) return { kind: "allprop", include: propKeys(child(body, NS.DAV, "include")) };
  throw new XmlParseError("propfind needs prop, allprop or propname");
}

/** `value` is the property element itself, so `value.text` and `value.children` hold the new value. */
export type ProppatchOp = { op: "set"; key: string; value: XmlElement } | { op: "remove"; key: string };

/** Read a PROPPATCH body (RFC 4918 §9.2) into its operations in document order. */
export function parseProppatch(body: XmlElement): ProppatchOp[] {
  if (body.ns !== NS.DAV || body.name !== "propertyupdate") throw new XmlParseError("expected DAV:propertyupdate");
  return body.children.flatMap((opEl): ProppatchOp[] => {
    if (opEl.ns !== NS.DAV || (opEl.name !== "set" && opEl.name !== "remove")) return [];
    return (child(opEl, NS.DAV, "prop")?.children ?? []).map((p): ProppatchOp => {
      const key = clark(p.ns, p.name);
      return opEl.name === "set" ? { op: "set", key, value: p } : { op: "remove", key };
    });
  });
}

type Depth = "0" | "1" | "infinity";

/**
 * The Depth header (trimmed, case-insensitive): `fallback` when absent, null
 * when the value isn't one of `allowed`.
 */
export function parseDepth(header: string | null, allowed: Depth[], fallback: Depth): Depth | null {
  if (header === null) return fallback;
  const v = header.trim().toLowerCase();
  return (allowed as string[]).includes(v) ? (v as Depth) : null;
}

/** The decoded path of a Destination header (absolute URL or path), or null when absent, unparsable or on another origin than `base`. */
export const parseDestination = (header: string | null, base: string): string | null => (header === null ? null : pathOf(header, base));

/** Overwrite: absent or `T` is true, `F` false, anything else null. */
export function parseOverwrite(header: string | null): boolean | null {
  if (header === null) return true;
  const v = header.trim().toUpperCase();
  return v === "T" ? true : v === "F" ? false : null;
}
