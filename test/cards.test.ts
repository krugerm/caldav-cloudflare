import { env as testEnv } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AppEnv } from "../src/env";
import { call, makeEnv, userWithPassword } from "./helpers";

const bytes = (name: string) => Uint8Array.from(atob(testEnv.FIXTURES[name]!), (c) => c.charCodeAt(0));
const b64 = (u: Uint8Array) => {
  let s = "";
  for (const b of u) s += String.fromCharCode(b);
  return btoa(s);
};
const vcf = { "Content-Type": "text/vcard; charset=utf-8" };
const card = (uid: string, extra = "") => `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:${uid}\r\n${extra}END:VCARD\r\n`;
const book = "/dav/addressbooks/alice/contacts/";
const MKBOOK = `<mkcol xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"><set><prop><resourcetype><collection/><C:addressbook/></resourcetype></prop></set></mkcol>`;

async function setup() {
  const { env, queue } = makeEnv();
  const { auth } = await userWithPassword(env);
  // the default address book is provisioned on first request
  expect((await call(env, "PROPFIND", book, { auth, headers: { Depth: "0" } })).status).toBe(207);
  queue.sent.length = 0;
  return { env, queue, auth };
}

const put = (env: AppEnv, auth: string, path: string, body: BodyInit, headers: Record<string, string> = vcf) =>
  call(env, "PUT", path, { auth, headers, body });

const clark = async (res: Response) => {
  const t = await res.text();
  return t;
};

describe("card PUT and GET", () => {
  const names = ["apple-contact.vcf", "apple-group.vcf", "davx5-contact.vcf", "thunderbird-contact.vcf", "vcard4-group.vcf", "folded-utf8.vcf", "bom.vcf", "lf-only.vcf", "photo-1mb.vcf"];
  for (const name of names) {
    it(`round-trips ${name} byte for byte`, async () => {
      const { env, auth } = await setup();
      const res = await put(env, auth, `${book}${name}`, bytes(name));
      expect(res.status).toBe(201);
      expect(res.headers.get("ETag")).toBeTruthy();
      const got = await call(env, "GET", `${book}${name}`, { auth });
      expect(got.status).toBe(200);
      expect(got.headers.get("Content-Type")).toBe("text/vcard; charset=utf-8");
      expect(got.headers.get("ETag")).toBe(res.headers.get("ETag"));
      expect(b64(new Uint8Array(await got.arrayBuffer()))).toBe(b64(bytes(name)));
    });
  }

  it("accepts no Content-Type and text/x-vcard, refuses text/calendar", async () => {
    const { env, auth } = await setup();
    expect((await put(env, auth, `${book}a.vcf`, new TextEncoder().encode(card("a")), {})).status).toBe(201); // bytes carry no default type
    expect((await put(env, auth, `${book}b.vcf`, card("b"), { "Content-Type": "text/x-vcard" })).status).toBe(201);
    const res = await put(env, auth, `${book}c.vcf`, card("c"), { "Content-Type": "text/calendar" });
    expect(res.status).toBe(403);
    expect(await clark(res)).toContain("supported-address-data");
  });

  it("refuses invalid and non-UTF-8 cards with valid-address-data", async () => {
    const { env, auth } = await setup();
    for (const body of [bytes("no-uid.vcf"), bytes("two-cards.vcf"), bytes("vcard21.vcf"), Uint8Array.of(0x42, 0xff, 0xfe)]) {
      const res = await put(env, auth, `${book}x.vcf`, body);
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).toContain("valid-address-data");
      expect(text).toContain("urn:ietf:params:xml:ns:carddav");
    }
  });

  it("refuses control characters", async () => {
    const { env, auth } = await setup();
    const res = await put(env, auth, `${book}x.vcf`, card("x", "NOTE:a\u0001b\r\n"));
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("valid-address-data");
  });

  it("answers 413 max-resource-size over the limit", async () => {
    const { env, auth } = await setup();
    const small = { ...env, MAX_OBJECT_BYTES: "100" } as AppEnv;
    const res = await put(small, auth, `${book}big.vcf`, card("big", "NOTE:" + "x".repeat(200) + "\r\n"));
    expect(res.status).toBe(413);
    const text = await res.text();
    expect(text).toContain("max-resource-size");
    expect(text).toContain("urn:ietf:params:xml:ns:carddav");
  });

  it("refuses a duplicate UID and a UID change with no-uid-conflict", async () => {
    const { env, auth } = await setup();
    await put(env, auth, `${book}one.vcf`, card("same"));
    const dup = await put(env, auth, `${book}two.vcf`, card("same"));
    expect(dup.status).toBe(403);
    const text = await dup.text();
    expect(text).toContain("no-uid-conflict");
    expect(text).toContain("urn:ietf:params:xml:ns:carddav");
    expect(text).toContain("/dav/addressbooks/alice/contacts/one.vcf");
    const change = await put(env, auth, `${book}one.vcf`, card("other"));
    expect(change.status).toBe(403);
    expect(await change.text()).toContain("no-uid-conflict");
  });

  it("replaces a card with 204", async () => {
    const { env, auth } = await setup();
    await put(env, auth, `${book}one.vcf`, card("one"));
    expect((await put(env, auth, `${book}one.vcf`, card("one", "NOTE:changed\r\n"))).status).toBe(204);
  });

  it("refuses a vCard in a calendar", async () => {
    const { env, auth } = await setup();
    const res = await put(env, auth, "/dav/calendars/alice/calendar/x.vcf", card("x"));
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("supported-calendar-data");
  });

  it("honours If-Match and If-None-Match", async () => {
    const { env, auth } = await setup();
    const etag = (await put(env, auth, `${book}one.vcf`, card("one"))).headers.get("ETag")!;
    expect((await put(env, auth, `${book}one.vcf`, card("one"), { ...vcf, "If-None-Match": "*" })).status).toBe(412);
    expect((await put(env, auth, `${book}one.vcf`, card("one"), { ...vcf, "If-Match": '"nope"' })).status).toBe(412);
    expect((await put(env, auth, `${book}one.vcf`, card("one", "NOTE:x\r\n"), { ...vcf, "If-Match": etag })).status).toBe(204);
    expect((await put(env, auth, `${book}new.vcf`, card("new"), { ...vcf, "If-Match": etag })).status).toBe(412);
  });

  it("emits card events", async () => {
    const { env, queue, auth } = await setup();
    await put(env, auth, `${book}one.vcf`, card("one"));
    expect(queue.sent).toHaveLength(1);
    expect(queue.sent[0]).toMatchObject({ type: "object.created", component: "VCARD", kind: "addressbook", object: "one.vcf", collection: "contacts" });
  });

  it("DELETE removes the card and logs object.deleted", async () => {
    const { env, queue, auth } = await setup();
    await put(env, auth, `${book}one.vcf`, card("one"));
    queue.sent.length = 0;
    expect((await call(env, "DELETE", `${book}one.vcf`, { auth })).status).toBe(204);
    expect((await call(env, "GET", `${book}one.vcf`, { auth })).status).toBe(404);
    expect(queue.sent[0]).toMatchObject({ type: "object.deleted", component: "VCARD", kind: "addressbook", object: "one.vcf" });
  });
});

describe("card MOVE", () => {
  const move = (env: AppEnv, auth: string, from: string, to: string) =>
    call(env, "MOVE", from, { auth, headers: { Destination: `https://cal.example.com${to}` } });

  it("moves a card between address books", async () => {
    const { env, queue, auth } = await setup();
    // a second address book needs MKCOL for addressbooks, so insert it directly
    const row = await env.DB.prepare("SELECT user_id FROM collections WHERE kind = 'addressbook' LIMIT 1").first<{ user_id: number }>();
    expect(row).toBeTruthy();
    await env.DB.prepare(
      "INSERT INTO collections (user_id, slug, displayname, components, kind, created_at, updated_at) VALUES (?, 'work', 'Work', 'VCARD', 'addressbook', 1, 1)",
    )
      .bind(row!.user_id)
      .run();
    const etag = (await put(env, auth, `${book}a.vcf`, card("a"))).headers.get("ETag")!;
    queue.sent.length = 0;
    const res = await move(env, auth, `${book}a.vcf`, "/dav/addressbooks/alice/work/a.vcf");
    expect(res.status).toBe(201);
    const moved = await call(env, "GET", "/dav/addressbooks/alice/work/a.vcf", { auth });
    expect(moved.headers.get("ETag")).toBe(etag);
    expect(await moved.text()).toBe(card("a"));
    expect(queue.sent.map((e) => [e.type, e.collection, e.object, e.kind, e.component])).toEqual([
      ["object.deleted", "contacts", "a.vcf", "addressbook", "VCARD"],
      ["object.created", "work", "a.vcf", "addressbook", "VCARD"],
    ]);
  });

  it("renames a card within an address book", async () => {
    const { env, auth } = await setup();
    await put(env, auth, `${book}a.vcf`, card("a"));
    expect((await move(env, auth, `${book}a.vcf`, `${book}b.vcf`)).status).toBe(201);
    expect((await call(env, "GET", `${book}b.vcf`, { auth })).status).toBe(200);
  });

  it("refuses a move between a book and a calendar with the destination's precondition", async () => {
    const { env, auth } = await setup();
    await put(env, auth, `${book}a.vcf`, card("a"));
    const toCal = await move(env, auth, `${book}a.vcf`, "/dav/calendars/alice/calendar/a.vcf");
    expect(toCal.status).toBe(403);
    expect(await toCal.text()).toContain("supported-calendar-data");

    const ics = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\nBEGIN:VEVENT\r\nUID:e\r\nDTSTAMP:20261016T000000Z\r\nDTSTART:20261020T100000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
    await put(env, auth, "/dav/calendars/alice/calendar/e.ics", ics, { "Content-Type": "text/calendar" });
    const toBook = await move(env, auth, "/dav/calendars/alice/calendar/e.ics", `${book}e.ics`);
    expect(toBook.status).toBe(403);
    expect(await toBook.text()).toContain("supported-address-data");
  });
});
