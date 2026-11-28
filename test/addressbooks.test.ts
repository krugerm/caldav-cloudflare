import { env as testEnv } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AppEnv } from "../src/env";
import { PreconditionFailed, runBatch } from "../src/store/batch";
import { resetSchemaForTests } from "../src/store/schema";
import { getAddressBookHomeProps, updateAddressBookHomePropsStatements } from "../src/store/users";
import { call, makeEnv, responses, userWithPassword, xml } from "./helpers";

const NSDECL = `xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/" xmlns:a="http://apple.com/ns/ical/" xmlns:x="http://example.com/ns/"`;
const pf = (...props: string[]) => `<?xml version="1.0"?><d:propfind ${NSDECL}><d:prop>${props.map((p) => `<${p}/>`).join("")}</d:prop></d:propfind>`;
const update = (inner: string) => `<?xml version="1.0"?><d:propertyupdate ${NSDECL}>${inner}</d:propertyupdate>`;
const set = (inner: string) => `<d:set><d:prop>${inner}</d:prop></d:set>`;
const MKBOOK = `<?xml version="1.0"?><d:mkcol ${NSDECL}><d:set><d:prop>
  <d:resourcetype><d:collection/><card:addressbook/></d:resourcetype>
  <d:displayname>Work</d:displayname>
  <card:addressbook-description>Work people</card:addressbook-description>
</d:prop></d:set></d:mkcol>`;
const MKBOOK_MIN = `<mkcol xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"><set><prop><resourcetype><collection/><C:addressbook/></resourcetype></prop></set></mkcol>`;
const MKCAL_MIN = `<mkcol xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><set><prop><resourcetype><collection/><C:calendar/></resourcetype></prop></set></mkcol>`;

const home = "/dav/addressbooks/alice/";
const book = `${home}contacts/`;
const vcf = { "Content-Type": "text/vcard; charset=utf-8" };
const card = (uid: string) => `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:${uid}\r\nEND:VCARD\r\n`;

async function setup() {
  const { env, queue } = makeEnv();
  const { auth, userId } = await userWithPassword(env);
  return { env, queue, auth, userId };
}

async function propfind(env: AppEnv, auth: string, path: string, body: string, depth = "0") {
  const res = await call(env, "PROPFIND", path, { auth, headers: { Depth: depth }, body });
  expect(res.status).toBe(207);
  return responses(await xml(res));
}

const names = (el: { children: { name: string }[] } | undefined) => (el?.children ?? []).map((c) => c.name);

describe("address-book collection properties", () => {
  it("reports the CardDAV set and hides the CalDAV-only properties", async () => {
    const { env, auth } = await setup();
    const r = (
      await propfind(
        env,
        auth,
        book,
        pf(
          "d:resourcetype",
          "d:supported-report-set",
          "card:supported-address-data",
          "card:max-resource-size",
          "card:supported-collation-set",
          "cs:getctag",
          "d:sync-token",
          "d:current-user-privilege-set",
          "c:supported-calendar-component-set",
          "a:calendar-color",
          "c:calendar-description",
          "c:supported-calendar-data",
          "c:max-resource-size",
        ),
      )
    ).get(book)!;
    expect(names(r.props.get("{DAV:}resourcetype")).sort()).toEqual(["addressbook", "collection"]);
    expect(r.props.get("{DAV:}resourcetype")!.children.find((c) => c.name === "addressbook")!.ns).toBe("urn:ietf:params:xml:ns:carddav");
    const reports = r.props.get("{DAV:}supported-report-set")!.children.map((s) => `${s.children[0]!.children[0]!.ns}|${s.children[0]!.children[0]!.name}`);
    expect(reports.sort()).toEqual(
      ["DAV:|sync-collection", "urn:ietf:params:xml:ns:carddav|addressbook-multiget", "urn:ietf:params:xml:ns:carddav|addressbook-query"].sort(),
    );
    const data = r.props.get("{urn:ietf:params:xml:ns:carddav}supported-address-data")!;
    expect(data.children).toHaveLength(1);
    expect(data.children[0]).toMatchObject({ name: "address-data-type", attrs: { "content-type": "text/vcard", version: "3.0" } });
    expect(Number(r.props.get("{urn:ietf:params:xml:ns:carddav}max-resource-size")!.text)).toBeGreaterThan(0);
    expect(r.props.get("{urn:ietf:params:xml:ns:carddav}supported-collation-set")!.children.map((c) => c.text)).toEqual([
      "i;ascii-casemap",
      "i;octet",
      "i;unicode-casemap",
    ]);
    expect(r.props.get("{http://calendarserver.org/ns/}getctag")!.text).toBeTruthy();
    expect(r.props.get("{DAV:}sync-token")!.text).toBeTruthy();
    for (const k of [
      "{urn:ietf:params:xml:ns:caldav}supported-calendar-component-set",
      "{http://apple.com/ns/ical/}calendar-color",
      "{urn:ietf:params:xml:ns:caldav}calendar-description",
      "{urn:ietf:params:xml:ns:caldav}supported-calendar-data",
      "{urn:ietf:params:xml:ns:caldav}max-resource-size",
    ]) {
      expect(r.missing.has(k), k).toBe(true);
      expect(r.props.has(k), k).toBe(false);
    }
    const privs = names({ children: r.props.get("{DAV:}current-user-privilege-set")!.children.map((p) => p.children[0]!) });
    expect(privs).toContain("write");
    expect(privs).not.toContain("read-free-busy");
  });

  it("keeps the address-data and collation properties off calendars", async () => {
    const { env, auth } = await setup();
    const r = (await propfind(env, auth, "/dav/calendars/alice/calendar/", pf("card:supported-address-data", "card:supported-collation-set", "card:max-resource-size", "c:supported-calendar-component-set", "card:addressbook-description", "d:current-user-privilege-set"))).get(
      "/dav/calendars/alice/calendar/",
    )!;
    expect(r.missing.has("{urn:ietf:params:xml:ns:carddav}supported-address-data")).toBe(true);
    expect(r.missing.has("{urn:ietf:params:xml:ns:carddav}supported-collation-set")).toBe(true);
    expect(r.missing.has("{urn:ietf:params:xml:ns:carddav}max-resource-size")).toBe(true);
    expect(r.missing.has("{urn:ietf:params:xml:ns:carddav}addressbook-description")).toBe(true);
    expect(r.props.has("{urn:ietf:params:xml:ns:caldav}supported-calendar-component-set")).toBe(true);
    const privs = r.props.get("{DAV:}current-user-privilege-set")!.children.map((p) => p.children[0]!.name);
    expect(privs).toContain("read-free-busy");
  });

  it("reports a card's content type as text/vcard", async () => {
    const { env, auth } = await setup();
    expect((await call(env, "PUT", `${book}a.vcf`, { auth, headers: vcf, body: card("a") })).status).toBe(201);
    const r = (await propfind(env, auth, `${book}a.vcf`, pf("d:getcontenttype", "d:getetag", "d:current-user-privilege-set"))).get(`${book}a.vcf`)!;
    expect(r.props.get("{DAV:}getcontenttype")!.text).toBe("text/vcard; charset=utf-8");
    expect(r.props.get("{DAV:}current-user-privilege-set")!.children.map((p) => p.children[0]!.name)).not.toContain("read-free-busy");
  });
});

describe("extended MKCOL for address books", () => {
  it("creates an address book with its properties and one event", async () => {
    const { env, queue, auth, userId } = await setup();
    const res = await call(env, "MKCOL", `${home}work/`, { auth, body: MKBOOK });
    expect(res.status).toBe(201);
    expect(res.headers.get("Location")).toBe(`${home}work/`);
    const row = await env.DB.prepare("SELECT kind, components, displayname, description FROM collections WHERE user_id = ? AND slug = 'work'")
      .bind(userId)
      .first<{ kind: string; components: string; displayname: string; description: string }>();
    expect(row).toEqual({ kind: "addressbook", components: "VCARD", displayname: "Work", description: "Work people" });
    const r = (await propfind(env, auth, `${home}work/`, pf("d:displayname", "card:addressbook-description", "d:resourcetype"))).get(`${home}work/`)!;
    expect(r.props.get("{DAV:}displayname")!.text).toBe("Work");
    expect(r.props.get("{urn:ietf:params:xml:ns:carddav}addressbook-description")!.text).toBe("Work people");
    expect(queue.sent).toHaveLength(1);
    expect(queue.sent[0]).toMatchObject({ type: "collection.created", collection: "work", kind: "addressbook" });
  });

  it("creates a bare address book", async () => {
    const { env, auth } = await setup();
    expect((await call(env, "MKCOL", `${home}plain/`, { auth, body: MKBOOK_MIN })).status).toBe(201);
    expect((await call(env, "PUT", `${home}plain/a.vcf`, { auth, headers: vcf, body: card("a") })).status).toBe(201);
  });

  it("refuses the wrong resourcetype for the area", async () => {
    const { env, auth } = await setup();
    for (const [path, body] of [
      ["/dav/calendars/alice/ab/", MKBOOK_MIN],
      [`${home}cal/`, MKCAL_MIN],
      [`${home}plain/`, undefined],
    ] as const) {
      const res = await call(env, "MKCOL", path, { auth, body });
      expect(res.status, path).toBe(403);
      expect(await res.text(), path).toContain("valid-resourcetype");
    }
    expect((await call(env, "PROPFIND", `${home}cal/`, { auth, headers: { Depth: "0" } })).status).toBe(404);
  });

  it("refuses a slug a calendar already uses, a foreign home and a restricted app password", async () => {
    const { env, auth } = await setup();
    expect((await call(env, "MKCOL", `${home}calendar/`, { auth, body: MKBOOK_MIN })).status).toBe(405);
    expect((await call(env, "MKCOL", `${home}contacts/`, { auth, body: MKBOOK_MIN })).status).toBe(405);
    expect((await call(env, "MKCOL", "/dav/addressbooks/bob/x/", { auth, body: MKBOOK_MIN })).status).toBe(404);
    const limited = await userWithPassword(env, "alice", JSON.stringify({ collections: ["contacts"] }));
    expect((await call(env, "MKCOL", `${home}new/`, { auth: limited.auth, body: MKBOOK_MIN })).status).toBe(403);
  });

  it("refuses calendar-only properties on an address book per property, creating nothing", async () => {
    const { env, auth } = await setup();
    const body = MKBOOK.replace("</d:prop>", `<c:calendar-description>x</c:calendar-description><a:calendar-color>#fff</a:calendar-color></d:prop>`);
    const res = await call(env, "MKCOL", `${home}mixed/`, { auth, body });
    expect(res.status).toBe(403);
    const text = await res.text();
    expect(text).toContain("calendar-description");
    expect(text).toContain("calendar-color");
    expect((await call(env, "PROPFIND", `${home}mixed/`, { auth, headers: { Depth: "0" } })).status).toBe(404);
  });

  it("refuses addressbook-description on a calendar", async () => {
    const { env, auth } = await setup();
    const body = `<d:mkcol ${NSDECL}><d:set><d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><card:addressbook-description>x</card:addressbook-description></d:prop></d:set></d:mkcol>`;
    expect((await call(env, "MKCOL", "/dav/calendars/alice/new/", { auth, body })).status).toBe(403);
  });
});

describe("PROPPATCH on an address book", () => {
  it("sets the description, the display name and a dead property", async () => {
    const { env, queue, auth } = await setup();
    queue.sent.length = 0;
    const res = await call(env, "PROPPATCH", book, {
      auth,
      body: update(set(`<card:addressbook-description>People</card:addressbook-description><d:displayname>Mine</d:displayname><x:tag>v</x:tag>`)),
    });
    expect(res.status).toBe(207);
    const r = (await propfind(env, auth, book, pf("card:addressbook-description", "d:displayname", "x:tag"))).get(book)!;
    expect(r.props.get("{urn:ietf:params:xml:ns:carddav}addressbook-description")!.text).toBe("People");
    expect(r.props.get("{DAV:}displayname")!.text).toBe("Mine");
    expect(r.props.get("{http://example.com/ns/}tag")!.text).toBe("v");
    expect(queue.sent.at(-1)).toMatchObject({ type: "collection.updated", collection: "contacts" });
  });

  it("answers 403 per property for calendar-only live properties and applies nothing", async () => {
    const { env, auth } = await setup();
    const res = await call(env, "PROPPATCH", book, {
      auth,
      body: update(
        set(
          `<d:displayname>Nope</d:displayname><c:calendar-description>x</c:calendar-description><c:calendar-timezone>x</c:calendar-timezone><a:calendar-color>#fff</a:calendar-color><a:calendar-order>1</a:calendar-order><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>`,
        ),
      ),
    });
    expect(res.status).toBe(207);
    const text = await res.text();
    expect(text.match(/403 Forbidden/g)).not.toBeNull();
    expect(text).toContain("424");
    expect(text).toContain("cannot-modify-protected-property");
    const r = (await propfind(env, auth, book, pf("d:displayname"))).get(book)!;
    expect(r.props.get("{DAV:}displayname")!.text).toBe("Contacts");
  });

  it("answers 403 for addressbook-description on a calendar", async () => {
    const { env, auth } = await setup();
    const res = await call(env, "PROPPATCH", "/dav/calendars/alice/calendar/", { auth, body: update(set(`<card:addressbook-description>x</card:addressbook-description>`)) });
    expect(res.status).toBe(207);
    expect(await res.text()).toContain("403 Forbidden");
    const r = (await propfind(env, auth, "/dav/calendars/alice/calendar/", pf("card:addressbook-description"))).get("/dav/calendars/alice/calendar/")!;
    expect(r.missing.has("{urn:ietf:params:xml:ns:carddav}addressbook-description")).toBe(true);
  });
});

const ME = `<cs:me-card><d:href>/dav/addressbooks/alice/contacts/me.vcf</d:href></cs:me-card>`;

describe("D-026 item 1, 2: dead properties on the address-book home", () => {
  it("stores me-card and returns it unchanged", async () => {
    const { env, auth, userId } = await setup();
    const res = await call(env, "PROPPATCH", home, { auth, body: update(set(ME + `<x:note>hi</x:note>`)) });
    expect(res.status).toBe(207);
    const text = await res.text();
    expect(text).not.toContain("403");
    expect(text).toContain("200 OK");
    const r = (await propfind(env, auth, home, pf("cs:me-card", "x:note"))).get(home)!;
    const me = r.props.get("{http://calendarserver.org/ns/}me-card")!;
    expect(me.children[0]).toMatchObject({ ns: "DAV:", name: "href", text: "/dav/addressbooks/alice/contacts/me.vcf" });
    expect(r.props.get("{http://example.com/ns/}note")!.text).toBe("hi");
    const row = await env.DB.prepare("SELECT addressbook_home_props AS p FROM users WHERE id = ?").bind(userId).first<{ p: string }>();
    expect(Object.keys(JSON.parse(row!.p)).sort()).toEqual(["{http://calendarserver.org/ns/}me-card", "{http://example.com/ns/}note"]);
    // the calendar home has none
    expect((await propfind(env, auth, "/dav/calendars/alice/", pf("cs:me-card"))).get("/dav/calendars/alice/")!.missing.has("{http://calendarserver.org/ns/}me-card")).toBe(true);
  });

  it("removes a dead property and lists dead properties in allprop and propname", async () => {
    const { env, auth } = await setup();
    await call(env, "PROPPATCH", home, { auth, body: update(set(ME)) });
    const all = await propfind(env, auth, home, `<d:propfind ${NSDECL}><d:allprop/></d:propfind>`);
    expect(all.get(home)!.props.has("{http://calendarserver.org/ns/}me-card")).toBe(true);
    const rm = await call(env, "PROPPATCH", home, { auth, body: update(`<d:remove><d:prop><cs:me-card/></d:prop></d:remove>`) });
    expect(rm.status).toBe(207);
    expect((await propfind(env, auth, home, pf("cs:me-card"))).get(home)!.missing.has("{http://calendarserver.org/ns/}me-card")).toBe(true);
  });

  it("refuses live properties on the home as protected, and applies nothing", async () => {
    const { env, auth } = await setup();
    const res = await call(env, "PROPPATCH", home, { auth, body: update(set(`<d:displayname>x</d:displayname>` + ME)) });
    const text = await res.text();
    expect(res.status).toBe(207);
    expect(text).toContain("403 Forbidden");
    expect(text).toContain("cannot-modify-protected-property");
    expect((await propfind(env, auth, home, pf("cs:me-card"))).get(home)!.missing.has("{http://calendarserver.org/ns/}me-card")).toBe(true);
  });

  it("refuses PROPPATCH on the principal and the calendar home as today", async () => {
    const { env, auth } = await setup();
    for (const path of ["/dav/principals/alice/", "/dav/calendars/alice/"]) {
      const res = await call(env, "PROPPATCH", path, { auth, body: update(set(ME)) });
      expect(res.status, path).toBe(207);
      expect(await res.text(), path).toContain("403 Forbidden");
    }
    expect((await propfind(env, auth, home, pf("cs:me-card"))).get(home)!.missing.has("{http://calendarserver.org/ns/}me-card")).toBe(true);
  });

  it("refuses a read-only app password", async () => {
    const { env } = await setup();
    const ro = await userWithPassword(env, "alice", JSON.stringify({ access: "read" }));
    expect((await call(env, "PROPPATCH", home, { auth: ro.auth, body: update(set(ME)) })).status).toBe(403);
  });

  it("rejects an update built on a stale copy of the home properties", async () => {
    const { env, userId } = await setup();
    const stale = await getAddressBookHomeProps(env.DB, userId);
    await runBatch(env.DB, updateAddressBookHomePropsStatements(env.DB, userId, stale, { "{x:}a": "<a xmlns='x:'/>" }));
    await expect(runBatch(env.DB, updateAddressBookHomePropsStatements(env.DB, userId, stale, { "{x:}b": "<b xmlns='x:'/>" }))).rejects.toBeInstanceOf(PreconditionFailed);
  });
});

describe("D-026 item 3: supported-address-data lists 3.0 only", () => {
  it("is the same on every address book, including a new one", async () => {
    const { env, auth } = await setup();
    await call(env, "MKCOL", `${home}work/`, { auth, body: MKBOOK_MIN });
    const res = await propfind(env, auth, home, pf("card:supported-address-data"), "1");
    for (const path of [`${home}contacts/`, `${home}work/`]) {
      const data = res.get(path)!.props.get("{urn:ietf:params:xml:ns:carddav}supported-address-data")!;
      expect(data.children.map((c) => [c.name, c.attrs["content-type"], c.attrs.version])).toEqual([["address-data-type", "text/vcard", "3.0"]]);
    }
  });
});

describe("D-026 item 7: unknown properties are 404 in a propstat", () => {
  it("does not fail a PROPFIND that asks for unknown CardDAV properties", async () => {
    const { env, auth } = await setup();
    for (const path of [home, book, "/dav/principals/alice/"]) {
      const r = (await propfind(env, auth, path, pf("card:no-such-thing", "cs:no-such-thing", "d:displayname", "card:addressbook-home-set"))).get(path)!;
      expect(r.missing.has("{urn:ietf:params:xml:ns:carddav}no-such-thing"), path).toBe(true);
      expect(r.missing.has("{http://calendarserver.org/ns/}no-such-thing"), path).toBe(true);
      expect(r.props.has("{DAV:}displayname"), path).toBe(true);
    }
  });
});

describe("D-026 item 8: principal and home properties for discovery", () => {
  it("returns the principal discovery set", async () => {
    const { env, auth } = await setup();
    const r = (await propfind(env, auth, "/dav/principals/alice/", pf("d:current-user-principal", "d:principal-URL", "card:addressbook-home-set", "c:calendar-home-set"))).get("/dav/principals/alice/")!;
    expect(r.props.get("{DAV:}current-user-principal")!.children[0]!.text).toBe("/dav/principals/alice/");
    expect(r.props.get("{DAV:}principal-URL")!.children[0]!.text).toBe("/dav/principals/alice/");
    expect(r.props.get("{urn:ietf:params:xml:ns:carddav}addressbook-home-set")!.children[0]!.text).toBe(home);
    expect(r.props.get("{urn:ietf:params:xml:ns:caldav}calendar-home-set")!.children[0]!.text).toBe("/dav/calendars/alice/");
  });

  it("lists each address book with the properties clients filter on", async () => {
    const { env, auth } = await setup();
    const r = (
      await propfind(
        env,
        auth,
        home,
        pf("d:resourcetype", "d:displayname", "d:current-user-privilege-set", "d:supported-report-set", "d:sync-token", "cs:getctag", "card:supported-address-data", "card:max-resource-size"),
        "1",
      )
    ).get(book)!;
    expect(names(r.props.get("{DAV:}resourcetype")).sort()).toEqual(["addressbook", "collection"]);
    expect(r.props.get("{DAV:}displayname")!.text).toBe("Contacts");
    expect(r.props.get("{DAV:}current-user-privilege-set")!.children.map((p) => p.children[0]!.name)).toContain("write");
    expect(r.props.get("{DAV:}supported-report-set")!.children.map((s) => s.children[0]!.children[0]!.name)).toEqual(
      expect.arrayContaining(["sync-collection", "addressbook-multiget", "addressbook-query"]),
    );
    for (const k of ["{DAV:}sync-token", "{http://calendarserver.org/ns/}getctag", "{urn:ietf:params:xml:ns:carddav}supported-address-data", "{urn:ietf:params:xml:ns:carddav}max-resource-size"]) {
      expect(r.props.has(k), k).toBe(true);
    }
  });
});

describe("D-026 item 9: /.well-known/carddav", () => {
  it("answers every method with the 301 to /dav/", async () => {
    const { env } = makeEnv();
    for (const method of ["GET", "PROPFIND", "OPTIONS", "HEAD", "POST"]) {
      for (const path of ["/.well-known/carddav", "/.well-known/carddav/"]) {
        const res = await call(env, method, path, {});
        expect(res.status, `${method} ${path}`).toBe(301);
        expect(res.headers.get("Location")).toBe("/dav/");
      }
    }
  });
});

describe("D-026 item 10: address books list in creation order", () => {
  it("lists the default book first even when a later slug sorts before it", async () => {
    const { env, auth, userId } = await setup();
    await env.DB.prepare("UPDATE collections SET created_at = 100 WHERE user_id = ? AND slug = 'contacts'").bind(userId).run();
    // created later, sorts earlier by slug
    await env.DB.prepare(
      "INSERT INTO collections (user_id, slug, displayname, components, kind, created_at, updated_at) VALUES (?, 'aaa', 'Aaa', 'VCARD', 'addressbook', 300, 300)",
    )
      .bind(userId)
      .run();
    await env.DB.prepare(
      "INSERT INTO collections (user_id, slug, displayname, components, kind, created_at, updated_at) VALUES (?, 'mmm', 'Mmm', 'VCARD', 'addressbook', 200, 200)",
    )
      .bind(userId)
      .run();
    const res = await call(env, "PROPFIND", home, { auth, headers: { Depth: "1" } });
    const hrefs = [...(await res.text()).matchAll(/<(?:\w+:)?href>([^<]*)<\/(?:\w+:)?href>/g)].map((m) => m[1]!);
    expect(hrefs).toEqual([home, `${home}contacts/`, `${home}mmm/`, `${home}aaa/`]);
    // calendars keep slug order
    const cal = await (await call(env, "PROPFIND", "/dav/calendars/alice/", { auth, headers: { Depth: "1" } })).text();
    expect(cal.indexOf("/calendar/")).toBeLessThan(cal.indexOf("/tasks/"));
  });

  it("breaks creation-time ties by id", async () => {
    const { env, auth, userId } = await setup();
    await env.DB.prepare("UPDATE collections SET created_at = 100 WHERE user_id = ?").bind(userId).run();
    await env.DB.prepare(
      "INSERT INTO collections (user_id, slug, displayname, components, kind, created_at, updated_at) VALUES (?, 'aaa', 'Aaa', 'VCARD', 'addressbook', 100, 100)",
    )
      .bind(userId)
      .run();
    const text = await (await call(env, "PROPFIND", home, { auth, headers: { Depth: "1" } })).text();
    expect(text.indexOf("/contacts/")).toBeLessThan(text.indexOf("/aaa/"));
  });
});

describe("D-026 schema-off discovery", () => {
  it("omits addressbook-home-set and the addressbook DAV token until the schema is ready", async () => {
    const { env, auth } = await setup();
    await testEnv.DB.prepare("ALTER TABLE users DROP COLUMN addressbook_home_props").run();
    resetSchemaForTests();
    try {
      const opt = await call(env, "OPTIONS", "/dav/");
      expect(opt.headers.get("DAV")).not.toContain("addressbook");
      expect(opt.headers.get("DAV")).toContain("calendar-access");
      const r = (await propfind(env, auth, "/dav/principals/alice/", pf("card:addressbook-home-set", "c:calendar-home-set"))).get("/dav/principals/alice/")!;
      expect(r.missing.has("{urn:ietf:params:xml:ns:carddav}addressbook-home-set")).toBe(true);
      expect(r.props.has("{urn:ietf:params:xml:ns:caldav}calendar-home-set")).toBe(true);
    } finally {
      await testEnv.DB.prepare("ALTER TABLE users ADD COLUMN addressbook_home_props TEXT NOT NULL DEFAULT '{}'").run();
      resetSchemaForTests();
    }
  });
});

/** An env whose first `times` two-statement batches (the guarded home-props write) lose a race to another PROPPATCH. */
function racingEnv(base: AppEnv, userId: number, times: number): { env: AppEnv; raced: () => number } {
  let raced = 0;
  const db = new Proxy(base.DB, {
    get(target, prop) {
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          if (statements.length === 2 && raced < times) {
            raced++;
            const other = JSON.stringify({ [`{http://example.com/ns/}raced${raced}`]: `<raced${raced} xmlns="http://example.com/ns/"/>` });
            await target.prepare("UPDATE users SET addressbook_home_props = ? WHERE id = ?").bind(other, userId).run();
          }
          return target.batch(statements);
        };
      }
      const v = Reflect.get(target, prop) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  return { env: { ...base, DB: db } as AppEnv, raced: () => raced };
}

describe("home PROPPATCH under a concurrent update", () => {
  it("re-reads and applies once after losing a race", async () => {
    const { env, auth, userId } = await setup();
    const racing = racingEnv(env, userId, 1);
    const res = await call(racing.env, "PROPPATCH", home, { auth, body: update(set(ME)) });
    expect(res.status).toBe(207);
    expect(await res.text()).toContain("200 OK");
    expect(racing.raced()).toBe(1);
    const stored = JSON.parse(await getAddressBookHomeProps(env.DB, userId)) as Record<string, string>;
    // the concurrent write survives and the retried one is stored on top of it
    expect(Object.keys(stored).sort()).toEqual(["{http://calendarserver.org/ns/}me-card", "{http://example.com/ns/}raced1"]);
  });

  it("answers 409 when it loses twice and stores nothing of its own", async () => {
    const { env, auth, userId } = await setup();
    const racing = racingEnv(env, userId, 2);
    const res = await call(racing.env, "PROPPATCH", home, { auth, body: update(set(ME)) });
    expect(res.status).toBe(409);
    expect(racing.raced()).toBe(2);
    expect(Object.keys(JSON.parse(await getAddressBookHomeProps(env.DB, userId)))).toEqual(["{http://example.com/ns/}raced2"]);
  });
});

describe("home PROPPATCH dead-property limits", () => {
  it("caps dead property storage with 507 and applies nothing", async () => {
    const { env, auth, userId } = await setup();
    const big = "x".repeat(70 * 1024);
    const res = await call(env, "PROPPATCH", home, { auth, body: update(set(`<x:small>v</x:small><x:big>${big}</x:big>`)) });
    const text = await res.text();
    expect(text).toContain("507 Insufficient Storage");
    expect(text).not.toContain("200 OK");
    expect(await getAddressBookHomeProps(env.DB, userId)).toBe("{}");
    const many = Array.from({ length: 65 }, (_, i) => `<x:p${i}>v</x:p${i}>`).join("");
    const res2 = await call(env, "PROPPATCH", home, { auth, body: update(set(many)) });
    expect(await res2.text()).toContain("507 Insufficient Storage");
    expect(await getAddressBookHomeProps(env.DB, userId)).toBe("{}");
  });
});

describe("home dead properties and scoped app passwords", () => {
  it("hides me-card from a password limited to some collections", async () => {
    const { env, auth } = await setup();
    expect((await call(env, "PROPPATCH", home, { auth, body: update(set(ME)) })).status).toBe(207);
    const scoped = await userWithPassword(env, "alice", JSON.stringify({ access: "read-write", collections: ["contacts"] }));
    const key = "{http://calendarserver.org/ns/}me-card";
    const limited = (await propfind(env, scoped.auth, home, pf("cs:me-card"))).get(home)!;
    expect(limited.missing.has(key)).toBe(true);
    expect(limited.props.has(key)).toBe(false);
    const all = await propfind(env, scoped.auth, home, `<d:propfind ${NSDECL}><d:allprop/></d:propfind>`);
    expect(all.get(home)!.props.has(key)).toBe(false);
    expect((await propfind(env, auth, home, pf("cs:me-card"))).get(home)!.props.has(key)).toBe(true);
  });
});
