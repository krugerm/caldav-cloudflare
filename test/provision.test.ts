import { describe, expect, it, vi } from "vitest";
import { getUserView, deleteUserAccount } from "../src/admin/service";
import { createCollectionStatements, listCollections } from "../src/store/collections";
import { runBatch } from "../src/store/batch";
import { ensureAddressBook } from "../src/store/provision";
import { getUser } from "../src/store/users";
import { nowSeconds } from "../src/util/time";
import { call, makeEnv, userWithPassword } from "./helpers";
import type { AppEnv } from "../src/env";

/** A user created the way a pre-CardDAV deployment did: flag 0, calendar and tasks only. */
async function legacyUser(e: AppEnv, username = "alice") {
  const u = await userWithPassword(e, username);
  await e.DB.prepare("DELETE FROM changes").run();
  await e.DB.prepare("DELETE FROM collections WHERE user_id = ? AND kind = 'addressbook'").bind(u.userId).run();
  await e.DB.prepare("UPDATE users SET addressbook_provisioned = 0 WHERE id = ?").bind(u.userId).run();
  return u;
}

const flag = async (e: AppEnv, id: number) =>
  (await e.DB.prepare("SELECT addressbook_provisioned AS p FROM users WHERE id = ?").bind(id).first<{ p: number }>())!.p;
const books = (e: AppEnv, id: number) => listCollections(e.DB, id, "addressbook");

describe("lazy address-book provisioning", () => {
  it("provisions on first DAV request", async () => {
    const { env: e, queue } = makeEnv();
    const u = await legacyUser(e);
    expect(await books(e, u.userId)).toHaveLength(0);
    const res = await call(e, "PROPFIND", "/dav/calendars/alice/", { auth: u.auth, headers: { Depth: "1" } });
    expect(res.status).toBe(207);
    const bs = await books(e, u.userId);
    expect(bs.map((b) => b.slug)).toEqual(["contacts"]);
    expect(bs[0]!.components).toBe("VCARD");
    expect(await flag(e, u.userId)).toBe(1);
    expect(queue.sent.map((ev) => [ev.type, ev.collection, ev.kind])).toEqual([["collection.created", "contacts", "addressbook"]]);
  });

  it("lists the lazily created book in the addressbook home on the same request", async () => {
    const { env: e } = makeEnv();
    const u = await legacyUser(e);
    const res = await call(e, "PROPFIND", "/dav/addressbooks/alice/", { auth: u.auth, headers: { Depth: "1" } });
    expect(res.status).toBe(207);
    expect(await res.text()).toContain("/dav/addressbooks/alice/contacts/");
  });

  it("does not provision again on later requests", async () => {
    const { env: e, queue } = makeEnv();
    const u = await legacyUser(e);
    await call(e, "PROPFIND", "/dav/calendars/alice/", { auth: u.auth, headers: { Depth: "0" } });
    await call(e, "PROPFIND", "/dav/calendars/alice/", { auth: u.auth, headers: { Depth: "0" } });
    expect(await books(e, u.userId)).toHaveLength(1);
    expect(queue.sent).toHaveLength(1);
  });

  it("uses addressbook when contacts is taken", async () => {
    const { env: e } = makeEnv();
    const u = await legacyUser(e);
    await runBatch(e.DB, createCollectionStatements(e.DB, u.userId, "contacts", ["VEVENT"], {}, { actor: "t", at: nowSeconds() }));
    await ensureAddressBook(e, u.userId);
    expect((await books(e, u.userId)).map((b) => b.slug)).toEqual(["addressbook"]);
    expect(await flag(e, u.userId)).toBe(1);
  });

  it("sets the flag and creates nothing when both slugs are taken", async () => {
    const { env: e, queue } = makeEnv();
    const u = await legacyUser(e);
    for (const slug of ["contacts", "addressbook"]) {
      await runBatch(e.DB, createCollectionStatements(e.DB, u.userId, slug, ["VEVENT"], {}, { actor: "t", at: nowSeconds() }));
    }
    await e.DB.prepare("DELETE FROM changes").run();
    await ensureAddressBook(e, u.userId);
    expect(await books(e, u.userId)).toHaveLength(0);
    expect(await flag(e, u.userId)).toBe(1);
    expect(queue.sent).toHaveLength(0);
  });

  it("two concurrent first requests create one book", async () => {
    const { env: e, queue } = makeEnv();
    const u = await legacyUser(e);
    await Promise.all([ensureAddressBook(e, u.userId), ensureAddressBook(e, u.userId)]);
    expect(await books(e, u.userId)).toHaveLength(1);
    expect((await e.DB.prepare("SELECT COUNT(*) AS n FROM changes").first<{ n: number }>())!.n).toBe(1);
    expect(queue.sent).toHaveLength(1);
  });

  it("a provisioning failure still serves the calendar request", async () => {
    const { env: base } = makeEnv();
    const u = await legacyUser(base);
    let failed = false;
    const db = new Proxy(base.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!failed) {
              failed = true;
              throw new Error("d1 unavailable");
            }
            return target.batch(stmts);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const e = { ...base, DB: db } as AppEnv;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await call(e, "PROPFIND", "/dav/calendars/alice/", { auth: u.auth, headers: { Depth: "1" } });
    expect(res.status).toBe(207);
    expect(failed).toBe(true);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    expect(await books(base, u.userId)).toHaveLength(0);
    expect(await flag(base, u.userId)).toBe(0);
    await call(e, "PROPFIND", "/dav/calendars/alice/", { auth: u.auth, headers: { Depth: "1" } });
    expect(await books(base, u.userId)).toHaveLength(1);
  });

  it("deleted book is not re-created", async () => {
    const { env: e } = makeEnv();
    const u = await legacyUser(e);
    await ensureAddressBook(e, u.userId);
    await e.DB.prepare("UPDATE collections SET deleted_at = ? WHERE user_id = ? AND kind = 'addressbook'").bind(nowSeconds(), u.userId).run();
    await ensureAddressBook(e, u.userId);
    expect(await books(e, u.userId)).toHaveLength(0);
  });

  it("admin user view provisions, user deletion does not", async () => {
    const { env: e } = makeEnv();
    const u = await legacyUser(e);
    const view = await getUserView(e, "alice");
    expect(view.collections.map((c) => c.slug)).toContain("contacts");
    expect(await flag(e, u.userId)).toBe(1);

    const bob = await legacyUser(e, "bob");
    await e.DB.prepare("DELETE FROM collections WHERE user_id = ?").bind(bob.userId).run();
    await deleteUserAccount(e, "bob");
    expect(await getUser(e.DB, "bob")).toBeNull();
    expect((await e.DB.prepare("SELECT COUNT(*) AS n FROM collections WHERE user_id = ?").bind(bob.userId).first<{ n: number }>())!.n).toBe(0);
  });
});
