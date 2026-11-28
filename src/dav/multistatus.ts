import { propResponse as pkgPropResponse, streamMultistatus as pkgStreamMultistatus, type PropResult } from "@krugerm/dav";
import { getProp } from "./props";
import type { DavContext, Resource } from "./context";
import { CALDAV_PREFIXES, type XNode } from "./xml";

export { multistatus, propNode, propstats, statusLine, statusResponse } from "@krugerm/dav";

export const propResponse = (ctx: DavContext, href: string, r: Resource, keys: string[], extra: PropResult[] = []): Promise<XNode> =>
  pkgPropResponse(href, keys, (k) => getProp(ctx, r, k), extra);

export const streamMultistatus = (head: XNode[], parts: AsyncIterable<XNode>, tail: XNode[] = []): Promise<Response> =>
  pkgStreamMultistatus(head, parts, tail, CALDAV_PREFIXES);
