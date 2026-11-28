// GET, HEAD, PUT and DELETE on calendar object resources.
import { canWrite } from "../auth/scope";
import { hasPreconditions, ifNoneMatchHolds, preconditionsOf, writePreconditionsHold } from "../http/conditional";
import { HttpError, pre } from "../http/errors";
import { readBytes } from "../http/body";
import { empty } from "../http/response";
import { InvalidCalendar } from "../ical/calendar";
import { indexObject } from "../ical/index";
import { PreconditionFailed, UniqueViolation } from "../store/batch";
import { storeBody } from "../store/bodies";
import { collectionIsLive, componentsOf, type CollectionKind, type CollectionRow } from "../store/collections";
import { deleteObjectStatements, getObject, getObjectByUid, putObjectStatements, readBody, type ObjectIndex, type ObjectRow } from "../store/objects";
import { httpDate, nowSeconds } from "../util/time";
import { InvalidCard, indexCard } from "../vcard/card";
import { commit, type DavContext, type Resource } from "./context";
import { href, isValidName, type Address } from "./paths";
import { resolve } from "./resolve";
import { XML_FORBIDDEN, d } from "./xml";

const preconditionFailed = () => new HttpError(412, "precondition failed");
const collectionGone = () => new HttpError(409, "the collection was deleted");
const readOnly = () => new HttpError(403, "this app password is read-only", pre.dav("need-privileges"));

const objectHeaders = (obj: ObjectRow, kind: CollectionKind) => ({
  "Content-Type": kind === "addressbook" ? "text/vcard; charset=utf-8" : "text/calendar; charset=utf-8",
  ETag: obj.etag,
  "Last-Modified": httpDate(obj.updated_at),
});

/** The precondition namespace and wording for the kind of collection an object lives in. */
const preOf = (kind: CollectionKind) => (kind === "addressbook" ? pre.carddav : pre.caldav);
const noun = (kind: CollectionKind) => (kind === "addressbook" ? "address" : "calendar");

export async function getObjectResource(ctx: DavContext, target: Resource, head: boolean): Promise<Response> {
  if (target.kind !== "object") {
    throw new HttpError(405, "GET is only supported on calendar objects and cards", undefined, { Allow: "OPTIONS, PROPFIND, PROPPATCH, REPORT, DELETE" });
  }
  const headers = objectHeaders(target.obj, target.coll.kind);
  const inm = ctx.request.headers.get("If-None-Match");
  if (inm !== null && !ifNoneMatchHolds(inm, target.obj.etag)) return empty(304, headers);
  const body = await readBody(ctx.env, target.obj);
  return new Response(head ? null : body, { headers: { ...headers, "Content-Length": String(target.obj.size) } });
}

/** Decode a body as UTF-8 without altering a single byte (BOM included). */
function decodeExact(bytes: Uint8Array, kind: CollectionKind): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new HttpError(403, `${noun(kind)} data must be UTF-8`, preOf(kind)(`valid-${noun(kind)}-data`));
  }
}

const CONTENT_TYPES: Record<CollectionKind, string[]> = {
  calendar: ["text/calendar"],
  addressbook: ["text/vcard", "text/x-vcard"],
};

function checkContentType(request: Request, kind: CollectionKind) {
  const ct = request.headers.get("Content-Type");
  if (ct === null) return;
  const type = ct.split(";")[0]!.trim().toLowerCase();
  if (!CONTENT_TYPES[kind].includes(type)) {
    throw new HttpError(403, `expected ${CONTENT_TYPES[kind][0]}`, preOf(kind)(`supported-${noun(kind)}-data`));
  }
}

/** Index a body for its collection's kind; throws the 403 the kind's preconditions call for. */
function indexFor(text: string, coll: CollectionRow): ObjectIndex {
  if (coll.kind === "addressbook") {
    try {
      const c = indexCard(text);
      return { uid: c.uid, component: c.component, dtstartUtc: null, dtendUtc: null, isRecurring: false };
    } catch (e) {
      if (e instanceof InvalidCard) throw new HttpError(403, e.message, pre.carddav(e.precondition));
      throw e;
    }
  }
  let index;
  try {
    index = indexObject(text);
  } catch (e) {
    if (e instanceof InvalidCalendar) throw new HttpError(403, e.message, pre.caldav(e.precondition));
    throw e;
  }
  if (!componentsOf(coll).includes(index.component as never)) {
    throw new HttpError(403, `this collection does not accept ${index.component}`, pre.caldav("supported-calendar-component"));
  }
  return index;
}

export async function putObject(ctx: DavContext, address: Address, target: Resource | null): Promise<Response> {
  if (address.kind !== "object") throw new HttpError(405, "PUT is only supported on object URLs", undefined, { Allow: "OPTIONS, PROPFIND, PROPPATCH, REPORT, DELETE" });
  if (!isValidName(address.object)) throw new HttpError(400, "invalid object name");
  let coll: CollectionRow;
  if (target?.kind === "object") coll = target.coll;
  else {
    const parent = await resolve(ctx, { kind: "collection", area: address.area, user: address.user, collection: address.collection });
    if (parent?.kind !== "collection") throw new HttpError(409, "the parent collection does not exist");
    coll = parent.coll;
  }
  if (!canWrite(ctx.principal.scope)) throw readOnly();
  checkContentType(ctx.request, coll.kind);
  const bytes = await readBytes(ctx.request, ctx.cfg.maxObjectBytes, () =>
    new HttpError(413, `${coll.kind === "addressbook" ? "card" : "calendar object"} too large`, preOf(coll.kind)("max-resource-size")),
  );
  const text = decodeExact(bytes, coll.kind);
  // XML 1.0 can't carry these even as character references, so an object holding
  // one would break every REPORT that returns it. Refuse it instead of rewriting it.
  if (XML_FORBIDDEN.test(text)) {
    throw new HttpError(403, "data contains control characters that DAV responses cannot carry", preOf(coll.kind)(`valid-${noun(coll.kind)}-data`));
  }

  const index = indexFor(text, coll);

  const preconditions = preconditionsOf(ctx.request);
  const body = await storeBody(ctx.env, ctx.cfg, bytes, text);
  const audit = { actor: ctx.principal.actor, at: nowSeconds() };
  let current = target?.kind === "object" ? target.obj : null;
  // Without client preconditions, a concurrent write between our read and the batch is retried once.
  for (let attempt = 0; ; attempt++) {
    if (!writePreconditionsHold(preconditions, current?.etag ?? null)) throw preconditionFailed();
    if (current && current.uid !== index.uid) throw uidChange(coll.kind);
    const owner = await getObjectByUid(ctx.env.DB, coll.id, index.uid);
    if (owner && owner.name !== address.object) throw uidConflict(address.user, coll, owner);
    try {
      await commit(
        ctx,
        putObjectStatements(ctx.env.DB, coll.id, address.object, index, body, current ? { exists: true, etag: current.etag } : { exists: false }, audit),
      );
      break;
    } catch (e) {
      if (e instanceof UniqueViolation && e.constraint.includes("uid")) {
        const other = await getObjectByUid(ctx.env.DB, coll.id, index.uid);
        throw other ? uidConflict(address.user, coll, other) : e;
      }
      if (!(e instanceof PreconditionFailed)) throw e;
      if (!(await collectionIsLive(ctx.env.DB, coll.id))) throw collectionGone();
      if (hasPreconditions(preconditions) || attempt > 0) throw preconditionFailed();
      current = await getObject(ctx.env.DB, coll.id, address.object);
    }
  }
  // The body is stored as sent, so the ETag is valid for the client's own copy (RFC 4791 §5.3.4).
  return empty(current ? 204 : 201, { ETag: body.etag });
}

export function uidConflict(user: string, coll: CollectionRow, owner: ObjectRow) {
  return new HttpError(403, "another object in this collection has the same UID", {
    ...preOf(coll.kind)("no-uid-conflict"),
    children: [d("href", href.object(user, coll.slug, owner.name, coll.kind))],
  });
}

/** §5.3.2.1: an object may not be replaced by one with a different UID. */
export const uidChange = (kind: CollectionKind = "calendar") =>
  new HttpError(403, "the replacement has a different UID from the object it replaces", preOf(kind)("no-uid-conflict"));

export async function deleteObject(ctx: DavContext, target: Extract<Resource, { kind: "object" }>): Promise<Response> {
  if (!canWrite(ctx.principal.scope)) throw readOnly();
  const preconditions = preconditionsOf(ctx.request);
  if (!writePreconditionsHold(preconditions, target.obj.etag)) throw preconditionFailed();
  let obj = target.obj;
  // Without client preconditions, a concurrent change between our read and the batch is retried once.
  for (let attempt = 0; ; attempt++) {
    try {
      await commit(ctx, deleteObjectStatements(ctx.env.DB, obj, { actor: ctx.principal.actor, at: nowSeconds() }));
      return empty(204);
    } catch (e) {
      if (!(e instanceof PreconditionFailed)) throw e;
      const now = await getObject(ctx.env.DB, target.coll.id, target.obj.name);
      if (!now || !(await collectionIsLive(ctx.env.DB, target.coll.id))) throw new HttpError(404, "not found");
      if (hasPreconditions(preconditions) || attempt > 0) throw preconditionFailed();
      obj = now;
    }
  }
}
