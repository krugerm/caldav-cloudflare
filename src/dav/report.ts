// REPORT: calendar-multiget, calendar-query, free-busy-query (RFC 4791 §7), addressbook-multiget (RFC 6352 §8.7), addressbook-query (§8.6) and sync-collection (RFC 6578).
import type ICAL from "ical.js";
import { HttpError, pre } from "../http/errors";
import { readXml } from "../http/body";
import { xmlResponse } from "../http/response";
import { InvalidCalendar, parseCalendar, parseTimezone } from "../ical/calendar";
import { expandCalendar, limitRecurrenceSet } from "../ical/expand";
import { FilterError, calendarMatches, filterIsComponentsOnly, parseBoundedRange, parseFilter, prefilterOf } from "../ical/filter";
import { CardFilterError, evaluateCard, type CardFilter, parseCardFilter } from "../vcard/filter";
import { busyPeriods, freeBusyCalendar, type BusyPeriod } from "../ical/freebusy";
import type { Range } from "../ical/timerange";
import { nowSeconds } from "../util/time";
import { getCollection, type CollectionKind, type CollectionRow } from "../store/collections";
import { getObjectsByName, listObjects, queryCandidates, readBody, type ObjectRow, type ObjectWithBody } from "../store/objects";
import type { DavContext, Resource } from "./context";
import { multistatus, propResponse, statusResponse, streamMultistatus } from "./multistatus";
import { areaOf, href, parseHref, type Area } from "./paths";
import { allPropKeys } from "./props";
import { childrenOf, propKeys } from "./propfind";
import { resolve } from "./resolve";
import { parseSyncToken, syncToken } from "./sync";
import { NS, child, children, clark, d, type XNode, type XmlElement } from "./xml";

const CALENDAR_DATA = clark(NS.CALDAV, "calendar-data");
const ADDRESS_DATA = clark(NS.CARDDAV, "address-data");
/** calendar-query bodies are loaded and evaluated this many at a time. */
const QUERY_PAGE = 50;
/** Bodies for a multiget or sync-collection response are loaded at most this many, and this many bytes, at a time (D-025). */
const BODY_BATCH = 50;
const BODY_BATCH_BYTES = 4 * 1024 * 1024;

interface Requested {
  keys: string[];
  /** Whether the body element (calendar-data or address-data) was asked for. */
  bodies: boolean;
  /** The body element's property key for the collection kind. */
  bodyKey: string;
  allprop: boolean;
  /** calendar-data's expand (§9.6.5) or limit-recurrence-set (§9.6.6) range. */
  expand?: Range;
  limitRecurrence?: Range;
}

/** A required start/end pair; a malformed one is a bad request. */
function boundedRange(el: XmlElement | undefined): Range | undefined {
  try {
    return parseBoundedRange(el);
  } catch (e) {
    if (e instanceof FilterError) throw new HttpError(400, e.message);
    throw e;
  }
}

/**
 * Requested property keys. The body element (calendar-data in a calendar,
 * address-data in an address book) is served from the body, the rest from
 * the property table.
 */
function requestedKeys(body: XmlElement, kind: CollectionKind): Requested {
  const bodyKey = kind === "calendar" ? CALENDAR_DATA : ADDRESS_DATA;
  const prop = child(body, NS.DAV, "prop");
  if (!prop) return { keys: [], bodies: false, bodyKey, allprop: true };
  const keys = propKeys(prop);
  const rest = { keys: keys.filter((k) => k !== bodyKey), bodies: keys.includes(bodyKey), bodyKey, allprop: false };
  if (kind === "addressbook") {
    // RFC 6352 §10.4: vCard is the only representation offered. The card is returned as stored
    // whatever 3.0 or 4.0 `version` names (D-026 item 4), and prop children are ignored (D-015).
    const data = child(prop, NS.CARDDAV, "address-data");
    // only the media type counts; parameters such as charset are ignored
    const version = data?.attrs.version?.trim();
    if (
      (data?.attrs["content-type"] ?? "text/vcard").split(";")[0]!.trim().toLowerCase() !== "text/vcard" ||
      (version !== undefined && version !== "3.0" && version !== "4.0")
    ) {
      throw new HttpError(403, "only text/vcard address data is supported", pre.carddav("supported-address-data"));
    }
    return rest;
  }
  const data = child(prop, NS.CALDAV, "calendar-data");
  // §9.6: iCalendar 2.0 is the only representation offered
  const contentType = (data?.attrs["content-type"] ?? "text/calendar").trim().toLowerCase();
  if (contentType !== "text/calendar" || (data?.attrs.version ?? "2.0").trim() !== "2.0") {
    throw new HttpError(403, "only text/calendar version 2.0 calendar data is supported", pre.caldav("supported-calendar-data"));
  }
  return {
    ...rest,
    expand: boundedRange(child(data, NS.CALDAV, "expand")),
    limitRecurrence: boundedRange(child(data, NS.CALDAV, "limit-recurrence-set")),
  };
}

type ObjectResource = Extract<Resource, { kind: "object" }>;

const collectionZone = (coll: CollectionRow) => (coll.timezone ? parseTimezone(coll.timezone) ?? undefined : undefined);

/**
 * calendar-data as requested: the stored body, or with expand or
 * limit-recurrence-set a rewritten copy for this response. An object that
 * can't be parsed is sent as stored. comp/prop selectors are not applied (D-015).
 */
function calendarData(text: string, req: Requested, zone?: ICAL.Timezone): string {
  if (!req.expand && !req.limitRecurrence) return text;
  try {
    const cal = parseCalendar(text);
    return req.expand ? expandCalendar(cal, req.expand, zone) : (limitRecurrenceSet(cal, req.limitRecurrence!, zone) ?? text);
  } catch (e) {
    console.error("calendar-data: could not rewrite object; sending it as stored", e);
    return text;
  }
}

async function objectResponse(ctx: DavContext, r: ObjectResource, req: Requested, body?: string, zone = collectionZone(r.coll)) {
  const keys = req.allprop ? allPropKeys(r) : req.keys;
  const extra = req.bodies ? [{ key: req.bodyKey, value: calendarData(body ?? (await readBody(ctx.env, r.obj)), req, zone) }] : [];
  return propResponse(ctx, href.object(r.user, r.coll.slug, r.obj.name, r.coll.kind), r, keys, extra);
}

/** One member a multiget or sync-collection answers for: `meta` is its row without the body, absent if there is none. */
interface Wanted {
  coll: CollectionRow;
  name: string;
  href: string;
  meta?: ObjectRow;
}

/**
 * Responses with bodies for `wanted`, in order. Bodies are loaded at most
 * BODY_BATCH objects and BODY_BATCH_BYTES (by the stored size) at a time, so
 * a large response never holds every body at once (D-025). Rows are re-read
 * with their bodies, so each ETag matches the body sent with it; a member
 * deleted since `meta` was read is a 404.
 */
async function* responsesWithBodies(ctx: DavContext, user: string, wanted: Wanted[], req: Requested): AsyncGenerator<XNode> {
  for (let i = 0; i < wanted.length; ) {
    let end = i;
    for (let count = 0, bytes = 0; end < wanted.length; end++) {
      const m = wanted[end]!.meta;
      if (!m) continue;
      if (count > 0 && (count === BODY_BATCH || bytes + m.size > BODY_BATCH_BYTES)) break;
      count++;
      bytes += m.size;
    }
    const batch = wanted.slice(i, end);
    i = end;
    const byCollection = new Map<number, { coll: CollectionRow; names: string[] }>();
    for (const w of batch) {
      if (!w.meta) continue;
      const entry = byCollection.get(w.coll.id) ?? { coll: w.coll, names: [] };
      entry.names.push(w.name);
      byCollection.set(w.coll.id, entry);
    }
    const loaded = new Map<string, ObjectWithBody>();
    for (const { coll, names } of byCollection.values()) {
      for (const o of await getObjectsByName(ctx.env.DB, coll.id, names, true)) loaded.set(`${coll.id}/${o.name}`, o);
    }
    for (const w of batch) {
      const obj = w.meta && loaded.get(`${w.coll.id}/${w.name}`);
      yield obj
        ? await objectResponse(ctx, { kind: "object", user, coll: w.coll, obj }, req, await readBody(ctx.env, obj))
        : statusResponse(w.href, 404);
    }
  }
}

/** The response for `wanted`: streamed when bodies were asked for, else built in one piece. */
async function membersResponse(ctx: DavContext, user: string, head: XNode[], wanted: Wanted[], req: Requested, tail: XNode[] = []): Promise<Response> {
  if (req.bodies) return streamMultistatus(head, responsesWithBodies(ctx, user, wanted, req), tail);
  const responses = [];
  for (const w of wanted) {
    responses.push(w.meta ? await objectResponse(ctx, { kind: "object", user, coll: w.coll, obj: w.meta }, req) : statusResponse(w.href, 404));
  }
  return xmlResponse(multistatus([...head, ...responses], tail));
}

/** The collection kind a REPORT addresses, or null outside the calendar and address book trees. */
function kindOfTarget(target: Resource): CollectionKind | null {
  if (target.kind === "home") return target.collKind;
  if (target.kind === "collection" || target.kind === "object") return target.coll.kind;
  return null;
}

/** Bodies of `candidates`, loaded a page at a time so a large collection doesn't sit in memory at once. */
async function* withBodies(ctx: DavContext, collectionId: number, candidates: ObjectRow[]): AsyncGenerator<{ obj: ObjectWithBody; text: string }> {
  for (let i = 0; i < candidates.length; i += QUERY_PAGE) {
    const page = candidates.slice(i, i + QUERY_PAGE);
    const loaded = await getObjectsByName(ctx.env.DB, collectionId, page.map((o) => o.name), true);
    for (const obj of loaded.sort((a, b) => (a.name < b.name ? -1 : 1))) yield { obj, text: await readBody(ctx.env, obj) };
  }
}

/** calendar-multiget (RFC 4791 §7.9) and addressbook-multiget (RFC 6352 §8.7). */
async function multiget(ctx: DavContext, target: Resource, body: XmlElement, kind: CollectionKind): Promise<Response> {
  const report = body.name;
  // hrefs are resolved one by one, so the request URI may be any collection in the user's tree
  if (kindOfTarget(target) === null) throw new HttpError(403, `${report} needs a collection or collection home`);
  const req = requestedKeys(body, kind);
  const hrefs = children(body, NS.DAV, "href").map((h) => h.text.trim());
  if (hrefs.length === 0) throw new HttpError(400, `${report} needs at least one href`);

  // group by collection so metadata loads in a few queries; hrefs that name no
  // member of this kind's tree are answered first, as before
  const byCollection = new Map<number, { coll: CollectionRow; names: { href: string; name: string }[] }>();
  const head = [];
  for (const h of hrefs) {
    const a = parseHref(h, ctx.url.href);
    const parent = a?.kind === "object" && a.area === areaOf(kind) ? await collectionFor(ctx, a.area, a.user, a.collection) : null;
    if (!parent || a?.kind !== "object") {
      head.push(statusResponse(h, 404));
      continue;
    }
    const entry = byCollection.get(parent.id) ?? { coll: parent, names: [] };
    entry.names.push({ href: h, name: a.object });
    byCollection.set(parent.id, entry);
  }
  // getObjectsByName binds 90 names per statement, inside D1's parameter limit (D-026 item 6)
  const wanted: Wanted[] = [];
  for (const { coll, names } of byCollection.values()) {
    const found = new Map((await getObjectsByName(ctx.env.DB, coll.id, names.map((n) => n.name), false)).map((o) => [o.name, o]));
    for (const n of names) wanted.push({ coll, name: n.name, href: n.href, meta: found.get(n.name) });
  }
  return membersResponse(ctx, ctx.principal.username, head, wanted, req);
}

const collectionCache = new WeakMap<DavContext, Map<string, CollectionRow | null>>();

async function collectionFor(ctx: DavContext, area: Area, user: string, slug: string): Promise<CollectionRow | null> {
  const cache = collectionCache.get(ctx) ?? new Map<string, CollectionRow | null>();
  collectionCache.set(ctx, cache);
  const key = JSON.stringify([area, user, slug]);
  if (!cache.has(key)) {
    const r = await resolve(ctx, { kind: "collection", area, user, collection: slug });
    cache.set(key, r?.kind === "collection" ? r.coll : null);
  }
  return cache.get(key)!;
}

/**
 * The zone for floating times: the request's C:timezone (an invalid one is the
 * client's error), else the collection's calendar-timezone (an invalid stored
 * one is ignored, so it can't break every query on the collection).
 */
function floatingZone(body: XmlElement, coll: CollectionRow): ICAL.Timezone | undefined {
  const requested = child(body, NS.CALDAV, "timezone")?.text;
  if (requested !== undefined) {
    const tz = parseTimezone(requested);
    if (!tz) throw new HttpError(403, "calendar timezone is not a valid VTIMEZONE", pre.caldav("valid-calendar-data"));
    return tz;
  }
  return collectionZone(coll);
}

/**
 * The calendar collections a calendar-query or free-busy-query searches: the
 * target's own collection, or on a calendar home with Depth 1 or infinity,
 * every collection the password can see (RFC 4791 §7.8, §7.10).
 */
async function searchedCollections(ctx: DavContext, target: Resource, report: string): Promise<CollectionRow[]> {
  if (target.kind === "collection" || target.kind === "object") return [target.coll];
  if (target.kind !== "home") throw new HttpError(403, `${report} needs a calendar collection or calendar home`);
  if ((ctx.request.headers.get("Depth") ?? "0").trim() === "0") return [];
  return (await childrenOf(ctx, target)).flatMap((r) => (r.kind === "collection" ? [r.coll] : []));
}

/** Candidate objects in one collection: just the target object, or the index pre-filter's matches. */
const candidatesIn = (ctx: DavContext, target: Resource, coll: CollectionRow, components: string[] | null, range: Range | null) =>
  target.kind === "object" ? Promise.resolve([target.obj]) : queryCandidates(ctx.env.DB, coll.id, components, range);

async function query(ctx: DavContext, target: Resource, body: XmlElement): Promise<Response> {
  let filter;
  try {
    filter = parseFilter(child(body, NS.CALDAV, "filter"));
  } catch (e) {
    if (e instanceof FilterError) throw new HttpError(403, e.message, pre.caldav(e.precondition));
    throw e;
  }
  const req = requestedKeys(body, "calendar");
  const { components, range } = prefilterOf(filter);
  const responses = [];
  for (const coll of await searchedCollections(ctx, target, "calendar-query")) {
    const zone = floatingZone(body, coll);
    const candidates = await candidatesIn(ctx, target, coll, components, range);
    const asResource = (obj: ObjectRow) => ({ kind: "object" as const, user: ctx.principal.username, coll, obj });

    // A filter that only names component types is settled by the SQL pre-filter; an
    // ETag-only answer to it (the common "list my tasks" query) needs no bodies at all.
    if (filterIsComponentsOnly(filter) && !req.bodies && target.kind !== "object") {
      responses.push(...(await Promise.all(candidates.map((obj) => objectResponse(ctx, asResource(obj), req)))));
      continue;
    }

    for await (const { obj, text } of withBodies(ctx, coll.id, candidates)) {
      let matched: boolean;
      try {
        // parse and evaluate together: parsing loads this object's time zones
        matched = calendarMatches(filter, parseCalendar(text), zone);
      } catch (e) {
        // One object the evaluator can't handle must not fail the whole report. It is
        // included: a false positive costs the client a download, a false negative hides data.
        console.error(`calendar-query: could not evaluate ${obj.name}; including it`, e);
        matched = !(e instanceof InvalidCalendar);
      }
      if (matched) responses.push(await objectResponse(ctx, asResource(obj), req, req.bodies ? text : undefined, zone));
    }
  }
  return xmlResponse(multistatus(responses));
}

/**
 * Cards of `rows` with their bodies, in order, loaded at most BODY_BATCH cards and BODY_BATCH_BYTES (by
 * the stored size) at a time (D-025). A card deleted since `rows` was read is skipped.
 */
async function* cardsWithBodies(ctx: DavContext, coll: CollectionRow, rows: ObjectRow[]): AsyncGenerator<{ obj: ObjectWithBody; text: string }> {
  for (let i = 0; i < rows.length; ) {
    let end = i;
    for (let bytes = 0; end < rows.length; end++) {
      if (end > i && (end - i === BODY_BATCH || bytes + rows[end]!.size > BODY_BATCH_BYTES)) break;
      bytes += rows[end]!.size;
    }
    const loaded = new Map((await getObjectsByName(ctx.env.DB, coll.id, rows.slice(i, end).map((r) => r.name), true)).map((o) => [o.name, o]));
    for (const r of rows.slice(i, end)) {
      const obj = loaded.get(r.name);
      if (obj) yield { obj, text: await readBody(ctx.env, obj) };
    }
    i = end;
  }
}

/** addressbook-query (RFC 6352 §8.6) on one address book: matches in name order, truncated by limit/nresults. */
async function addressbookQuery(ctx: DavContext, target: Resource, body: XmlElement): Promise<Response> {
  if (target.kind !== "collection") throw new HttpError(403, "addressbook-query needs an address book collection", pre.dav("supported-report"));
  let filter: CardFilter;
  try {
    filter = parseCardFilter(child(body, NS.CARDDAV, "filter"));
  } catch (e) {
    if (e instanceof CardFilterError) throw new HttpError(403, e.message, pre.carddav(e.precondition));
    throw e;
  }
  const req = requestedKeys(body, "addressbook");
  const limitText = child(child(body, NS.CARDDAV, "limit"), NS.CARDDAV, "nresults")?.text.trim();
  const limit = limitText === undefined ? null : Number(limitText);
  if (limit !== null && !(Number.isInteger(limit) && limit > 0)) throw new HttpError(400, "invalid nresults");

  const { coll } = target;
  const user = target.user;
  /** Matching cards in name order; the body is included only when it was loaded. */
  async function* matching(): AsyncGenerator<{ obj: ObjectRow; text?: string }> {
    const rows = await listObjects(ctx.env.DB, coll.id);
    // no conditions: every card matches and bodies are read only if the response needs them
    if (filter.props.length === 0 && !req.bodies) {
      for (const obj of rows) yield { obj };
      return;
    }
    for await (const { obj, text } of cardsWithBodies(ctx, coll, rows)) {
      if (evaluateCard(filter, text, obj.name)) yield { obj, text };
    }
  }
  async function* responses(): AsyncGenerator<XNode> {
    let found = 0;
    for await (const { obj, text } of matching()) {
      // RFC 6352 §8.6.2: a further match means the result was truncated; a 507 for the request URI says so
      if (limit !== null && found === limit) {
        yield statusResponse(href.collection(user, coll.slug, coll.kind), 507);
        return;
      }
      found++;
      yield await objectResponse(ctx, { kind: "object", user, coll, obj }, req, text);
    }
  }
  return streamMultistatus([], responses());
}

/** free-busy-query (§7.10): a VFREEBUSY of the VEVENTs in the range, read privilege required. */
async function freeBusy(ctx: DavContext, target: Resource, body: XmlElement): Promise<Response> {
  const range = boundedRange(child(body, NS.CALDAV, "time-range"));
  if (!range) throw new HttpError(400, "free-busy-query needs a time-range");
  const periods: BusyPeriod[] = [];
  for (const coll of await searchedCollections(ctx, target, "free-busy-query")) {
    const zone = collectionZone(coll);
    for await (const { obj, text } of withBodies(ctx, coll.id, await candidatesIn(ctx, target, coll, ["VEVENT"], range))) {
      try {
        periods.push(...busyPeriods(parseCalendar(text), range, zone));
      } catch (e) {
        console.error(`free-busy-query: could not evaluate ${obj.name}; leaving it out`, e);
      }
    }
  }
  return new Response(freeBusyCalendar(periods, range, nowSeconds()), { headers: { "Content-Type": "text/calendar; charset=utf-8" } });
}

async function syncCollection(ctx: DavContext, target: Resource, body: XmlElement): Promise<Response> {
  if (target.kind !== "collection") throw new HttpError(403, "sync-collection needs a calendar or address book collection");
  // re-read so the token reflects the state the change query sees
  const coll = (await getCollection(ctx.env.DB, target.coll.user_id, target.coll.slug)) ?? target.coll;
  const req = requestedKeys(body, coll.kind);
  // RFC 6578 §6.3: 1 or infinite; a collection here has no child collections, so both mean the same
  const level = child(body, NS.DAV, "sync-level")?.text.trim() ?? "1";
  if (level !== "1" && level !== "infinite") throw new HttpError(400, "sync-level must be 1 or infinite");
  const tokenText = child(body, NS.DAV, "sync-token")?.text.trim() ?? "";
  const limitText = child(child(body, NS.DAV, "limit"), NS.DAV, "nresults")?.text.trim();
  const limit = limitText ? Number(limitText) : null;
  if (limit !== null && !(Number.isInteger(limit) && limit > 0)) throw new HttpError(400, "invalid nresults");
  const self = href.collection(target.user, coll.slug, coll.kind);
  const invalidToken = () => new HttpError(403, "sync token is invalid or too old", pre.dav("valid-sync-token"));

  let changed: { name: string; revision: number }[];
  let listing: ObjectRow[] | null = null;
  if (tokenText === "") {
    listing = await listObjects(ctx.env.DB, coll.id);
    if (limit !== null && listing.length > limit) {
      throw new HttpError(507, "initial sync exceeds the requested limit", pre.dav("number-of-matches-within-limits"));
    }
    changed = listing.map((o) => ({ name: o.name, revision: coll.sync_revision }));
  } else {
    const token = parseSyncToken(tokenText);
    if (!token || token.collectionId !== coll.id || token.revision > coll.sync_revision || token.revision < coll.pruned_revision) {
      throw invalidToken();
    }
    const { results } = await ctx.env.DB.prepare(
      `SELECT object_name AS name, MAX(revision) AS revision FROM changes
       WHERE collection_id = ? AND revision > ? AND revision <= ? AND object_name IS NOT NULL
       GROUP BY object_name ORDER BY revision`,
    )
      .bind(coll.id, token.revision, coll.sync_revision)
      .all<{ name: string; revision: number }>();
    changed = results;
  }

  let newToken = syncToken(coll);
  const extra = [];
  if (limit !== null && changed.length > limit) {
    changed = changed.slice(0, limit);
    newToken = syncToken({ id: coll.id, sync_revision: changed.at(-1)!.revision });
    // RFC 6578 §3.6: a 507 response for the collection marks the result as truncated
    extra.push(statusResponse(self, 507));
  }

  // metadata only here (the initial listing already has it); bodies, when asked for, load in batches
  const rows = listing ?? (await getObjectsByName(ctx.env.DB, coll.id, changed.map((c) => c.name), false));
  const objects = new Map(rows.map((o) => [o.name, o]));
  const wanted = changed.map((c) => ({ coll, name: c.name, href: href.object(target.user, coll.slug, c.name, coll.kind), meta: objects.get(c.name) }));
  return membersResponse(ctx, target.user, [], wanted, req, [...extra, d("sync-token", newToken)]);
}

export async function report(ctx: DavContext, target: Resource): Promise<Response> {
  const body = await readXml(ctx.request);
  if (!body) throw new HttpError(400, "REPORT needs a body");
  const key = clark(body.ns, body.name);
  if (key === clark(NS.DAV, "sync-collection")) return syncCollection(ctx, target, body);
  const handlers: Record<string, [CollectionKind, () => Promise<Response>]> = {
    [clark(NS.CALDAV, "calendar-multiget")]: ["calendar", () => multiget(ctx, target, body, "calendar")],
    [clark(NS.CARDDAV, "addressbook-multiget")]: ["addressbook", () => multiget(ctx, target, body, "addressbook")],
    [clark(NS.CALDAV, "calendar-query")]: ["calendar", () => query(ctx, target, body)],
    [clark(NS.CARDDAV, "addressbook-query")]: ["addressbook", () => addressbookQuery(ctx, target, body)],
    [clark(NS.CALDAV, "free-busy-query")]: ["calendar", () => freeBusy(ctx, target, body)],
  };
  const handler = handlers[key];
  if (handler) {
    // a report of one kind addressed to the other kind's tree is not offered there
    const k = kindOfTarget(target);
    if (k !== null && k !== handler[0]) throw new HttpError(403, `${body.name} is not supported on this resource`, pre.dav("supported-report"));
    return handler[1]();
  }
  throw new HttpError(403, `unsupported report ${key}`, pre.dav("supported-report"));
}
