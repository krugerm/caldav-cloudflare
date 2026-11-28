import { canManageCollections, canSeeCollection } from "../auth/scope";
import { HttpError } from "../http/errors";
import { getCollection } from "../store/collections";
import { getObject } from "../store/objects";
import { getAddressBookHomeProps } from "../store/users";
import type { DavContext, Resource } from "./context";
import { kindOf, type Address } from "./paths";

export const notFound = () => new HttpError(404, "not found");

/**
 * Resolve an address to a resource the principal may see, or null if it
 * doesn't exist. Other users' resources and collections outside the app
 * password's scope are reported as missing, so they can't be enumerated.
 */
export async function resolve(ctx: DavContext, a: Address): Promise<Resource | null> {
  switch (a.kind) {
    case "root":
    case "principals":
      return { kind: a.kind };
    case "principal":
      return a.user === ctx.principal.username ? { kind: "principal", user: a.user } : null;
    case "home": {
      if (a.user !== ctx.principal.username) return null;
      const collKind = kindOf(a.area);
      // only the address-book home keeps dead properties (D-026 item 2)
      // a password limited to some collections must not read them (me-card names a card it may not see)
      if (collKind === "addressbook" && canManageCollections(ctx.principal.scope)) {
        return { kind: "home", user: a.user, collKind, deadProps: await getAddressBookHomeProps(ctx.env.DB, ctx.principal.userId) };
      }
      return { kind: "home", user: a.user, collKind };
    }
    case "collection":
    case "object": {
      if (a.user !== ctx.principal.username || !canSeeCollection(ctx.principal.scope, a.collection)) return null;
      const coll = await getCollection(ctx.env.DB, ctx.principal.userId, a.collection);
      // a slug is unique per user, so a collection of the other kind is simply not in this area
      if (!coll || coll.kind !== kindOf(a.area)) return null;
      if (a.kind === "collection") return { kind: "collection", user: a.user, coll };
      const obj = await getObject(ctx.env.DB, coll.id, a.object);
      return obj ? { kind: "object", user: a.user, coll, obj } : null;
    }
  }
}

/** Resolve or throw 404. */
export async function resolveExisting(ctx: DavContext, a: Address): Promise<Resource> {
  const r = await resolve(ctx, a);
  if (!r) throw notFound();
  return r;
}
