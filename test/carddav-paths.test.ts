import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { parsePath } from "../src/dav/paths";
import { resetSchemaForTests } from "../src/store/schema";
import { call, makeEnv, userWithPassword } from "./helpers";

const hrefsOf = (body: string) => [...body.matchAll(/<(?:\w+:)?href>([^<]*)<\/(?:\w+:)?href>/g)].map((m) => m[1]!);

describe("parsePath areas", () => {
  it("parses addressbooks addresses", () => {
    expect(parsePath("/dav/addressbooks/alice/contacts/x.vcf")).toEqual({ kind: "object", area: "addressbooks", user: "alice", collection: "contacts", object: "x.vcf" });
    expect(parsePath("/dav/addressbooks/alice/")).toEqual({ kind: "home", area: "addressbooks", user: "alice" });
    expect(parsePath("/dav/calendars/alice/calendar/")).toEqual({ kind: "collection", area: "calendars", user: "alice", collection: "calendar" });
  });
});

describe("CardDAV discovery", () => {
  it("keeps kinds in their own areas", async () => {
    const { env: e } = makeEnv();
    const { auth } = await userWithPassword(e);
    expect((await call(e, "PROPFIND", "/dav/calendars/alice/contacts/", { auth, headers: { Depth: "0" } })).status).toBe(404);
    expect((await call(e, "PROPFIND", "/dav/addressbooks/alice/calendar/", { auth, headers: { Depth: "0" } })).status).toBe(404);
    expect((await call(e, "PROPFIND", "/dav/addressbooks/alice/contacts/", { auth, headers: { Depth: "0" } })).status).toBe(207);
  });

  it("lists only the matching kind in each home", async () => {
    const { env: e } = makeEnv();
    const { auth } = await userWithPassword(e);
    const ab = hrefsOf(await (await call(e, "PROPFIND", "/dav/addressbooks/alice/", { auth, headers: { Depth: "1" } })).text());
    expect(ab).toEqual(["/dav/addressbooks/alice/", "/dav/addressbooks/alice/contacts/"]);
    const cal = hrefsOf(await (await call(e, "PROPFIND", "/dav/calendars/alice/", { auth, headers: { Depth: "1" } })).text());
    expect(cal).toEqual(["/dav/calendars/alice/", "/dav/calendars/alice/calendar/", "/dav/calendars/alice/tasks/"]);
  });

  it("advertises addressbook-home-set on the principal", async () => {
    const { env: e } = makeEnv();
    const { auth } = await userWithPassword(e);
    const body = `<d:propfind xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><card:addressbook-home-set/></d:prop></d:propfind>`;
    const res = await call(e, "PROPFIND", "/dav/principals/alice/", { auth, headers: { Depth: "0" }, body });
    const text = await res.text();
    expect(text).toContain("addressbook-home-set");
    expect(hrefsOf(text)).toContain("/dav/addressbooks/alice/");
  });

  it("redirects /.well-known/carddav", async () => {
    const { env: e } = makeEnv();
    for (const p of ["/.well-known/carddav", "/.well-known/carddav/"]) {
      const res = await call(e, "GET", p);
      expect(res.status).toBe(301);
      expect(res.headers.get("Location")).toBe("/dav/");
    }
  });

  it("OPTIONS advertises addressbook", async () => {
    const { env: e } = makeEnv();
    const res = await call(e, "OPTIONS", "/dav/");
    expect(res.headers.get("DAV")).toContain("addressbook");
  });

  it("answers 503 for addressbooks when the schema is off", async () => {
    const { env: e } = makeEnv();
    const { auth } = await userWithPassword(e);
    await env.DB.prepare("ALTER TABLE collections DROP COLUMN kind").run();
    await env.DB.prepare("ALTER TABLE users DROP COLUMN addressbook_provisioned").run();
    resetSchemaForTests();
    const res = await call(e, "PROPFIND", "/dav/addressbooks/alice/", { auth, headers: { Depth: "0" } });
    expect(res.status).toBe(503);
    expect((await call(e, "PROPFIND", "/dav/calendars/alice/", { auth, headers: { Depth: "0" } })).status).toBe(207);
  });
});
