// CalDAV/CardDAV view of the shared XML helpers: the package's serialiser with this server's prefixes bound.
import {
  NS as DAV_NS,
  el,
  namespacePrefixes as pkgNamespacePrefixes,
  serialize as pkgSerialize,
  serializeFragment as pkgSerializeFragment,
  writeElement as pkgWriteElement,
  type PrefixMap,
  type XNode,
  type XmlElement,
} from "@krugerm/dav";

export {
  XML_DECLARATION,
  XML_FORBIDDEN,
  XmlParseError,
  child,
  children,
  clark,
  d,
  declarations,
  el,
  escapeXml,
  parseClark,
  parseXml,
  type XNode,
  type XmlElement,
} from "@krugerm/dav";

export const NS = {
  DAV: DAV_NS.DAV,
  CALDAV: "urn:ietf:params:xml:ns:caldav",
  CARDDAV: "urn:ietf:params:xml:ns:carddav",
  CS: "http://calendarserver.org/ns/",
  APPLE: "http://apple.com/ns/ical/",
} as const;

export const CALDAV_PREFIXES: PrefixMap = {
  [NS.DAV]: "d",
  [NS.CALDAV]: "c",
  [NS.CARDDAV]: "card",
  [NS.CS]: "cs",
  [NS.APPLE]: "ical",
};

export const c = (name: string, children?: XNode[] | string) => el(NS.CALDAV, name, children);
export const card = (name: string, children?: XNode[] | string) => el(NS.CARDDAV, name, children);

export const namespacePrefixes = (root: XNode) => pkgNamespacePrefixes(root, CALDAV_PREFIXES);
export const serialize = (root: XNode) => pkgSerialize(root, CALDAV_PREFIXES);
export const writeElement = (node: XNode, prefixes: Map<string, string>) => pkgWriteElement(node, prefixes, CALDAV_PREFIXES);
export const serializeFragment = (e: XmlElement) => pkgSerializeFragment(e, CALDAV_PREFIXES);
