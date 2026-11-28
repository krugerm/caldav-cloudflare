import { env as testEnv } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AppEnv } from "../src/env";
import { multistatus, statusResponse, streamMultistatus } from "../src/dav/multistatus";
import { NS, d, el, parseXml, serialize, type XNode } from "../src/dav/xml";
import { call, makeEnv, responses, userWithPassword, xml } from "./helpers";

const text = (name: string) => new TextDecoder().decode(Uint8Array.from(atob(testEnv.FIXTURES[name]!), (c) => c.charCodeAt(0)));
const vcf = { "Content-Type": "text/vcard; charset=utf-8" };
const ics = { "Content-Type": "text/calendar; charset=utf-8" };
const book = "/dav/addressbooks/alice/contacts/";
const cal = "/dav/calendars/alice/calendar/";
const NSDECL = `xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"`;
const ADDR = "{urn:ietf:params:xml:ns:carddav}address-data";
const FIXTURES = ["apple-contact.vcf", "davx5-contact.vcf", "thunderbird-contact.vcf"];

const card = (uid: string, extra = "") => `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:${uid}\r\n${extra}END:VCARD\r\n`;
const event = (uid: string) =>
  `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nDTSTAMP:20261016T000000Z\r\nDTSTART:20261020T100000Z\r\nDTEND:20261020T110000Z\r\nSUMMARY:Event ${uid}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;

async function setup() {
  const { env } = makeEnv();
  const { auth } = await userWithPassword(env);
  // the default address book is provisioned on first request
  expect((await call(env, "PROPFIND", book, { auth, headers: { Depth: "0" } })).status).toBe(207);
  return { env, auth };
}

async function put(env: AppEnv, auth: string, path: string, body: string, headers = vcf) {
  const res = await call(env, "PUT", path, { auth, headers, body });
  expect(res.status, `PUT ${path}`).toBeLessThan(300);
  return res.headers.get("ETag")!;
}

const report = (env: AppEnv, auth: string, path: string, body: string, depth = "1") =>
  call(env, "REPORT", path, { auth, headers: { Depth: depth, "Content-Type": "application/xml" }, body });

const multiget = (hrefs: string[], data = "<C:address-data/>") =>
  `<C:addressbook-multiget ${NSDECL}><D:prop><D:getetag/>${data}</D:prop>${hrefs.map((h) => `<D:href>${h}</D:href>`).join("")}</C:addressbook-multiget>`;

const sync = (token: string, props = "<D:getetag/><C:address-data/>") =>
  `<D:sync-collection ${NSDECL}><D:sync-token>${token}</D:sync-token><D:sync-level>1</D:sync-level><D:prop>${props}</D:prop></D:sync-collection>`;

describe("addressbook-multiget", () => {
  it("returns each stored card byte for byte, and 404 for a missing href", async () => {
    const { env, auth } = await setup();
    const etags = new Map<string, string>();
    for (const f of FIXTURES) etags.set(f, await put(env, auth, `${book}${f}`, text(f)));
    const res = await report(env, auth, book, multiget([...FIXTURES.map((f) => `${book}${f}`), `${book}missing.vcf`]));
    expect(res.status).toBe(207);
    expect(res.headers.get("Content-Type")).toBe("application/xml; charset=utf-8");
    const all = responses(await xml(res));
    for (const f of FIXTURES) {
      const r = all.get(`${book}${f}`)!;
      expect(r.props.get("{DAV:}getetag")!.text).toBe(etags.get(f));
      // the parser decodes &#13;, so CRLF compares exactly
      expect(r.props.get(ADDR)!.text).toBe(text(f));
    }
    expect(all.get(`${book}missing.vcf`)!.status).toContain("404");
  });

  it("returns a 3.0 card as stored when version 4.0 is asked for", async () => {
    const { env, auth } = await setup();
    await put(env, auth, `${book}a.vcf`, text("apple-contact.vcf"));
    const res = await report(env, auth, book, multiget([`${book}a.vcf`], `<C:address-data content-type="text/vcard" version="4.0"/>`));
    expect(res.status).toBe(207);
    expect(responses(await xml(res)).get(`${book}a.vcf`)!.props.get(ADDR)!.text).toBe(text("apple-contact.vcf"));
  });

  it("refuses a non-vCard address-data type with supported-address-data", async () => {
    const { env, auth } = await setup();
    await put(env, auth, `${book}a.vcf`, card("a"));
    const res = await report(env, auth, book, multiget([`${book}a.vcf`], `<C:address-data content-type="text/calendar"/>`));
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toContain("supported-address-data");
    expect(body).toContain("urn:ietf:params:xml:ns:carddav");
  });

  it("accepts a text/vcard content type with parameters", async () => {
    const { env, auth } = await setup();
    await put(env, auth, `${book}a.vcf`, card("a"));
    const res = await report(env, auth, book, multiget([`${book}a.vcf`], `<C:address-data content-type="Text/VCard; charset=utf-8"/>`));
    expect(res.status).toBe(207);
    expect(responses(await xml(res)).get(`${book}a.vcf`)!.props.get(ADDR)!.text).toBe(card("a"));
  });

  it("returns the whole card when address-data names properties", async () => {
    const { env, auth } = await setup();
    const body = card("a", "EMAIL:a@example.com\r\nTEL:+1 555 0100\r\n");
    await put(env, auth, `${book}a.vcf`, body);
    const res = await report(env, auth, book, multiget([`${book}a.vcf`], `<C:address-data><C:prop name="EMAIL"/></C:address-data>`));
    expect(responses(await xml(res)).get(`${book}a.vcf`)!.props.get(ADDR)!.text).toBe(body);
  });

  it("works on the address book home and answers 500 hrefs", async () => {
    const { env, auth } = await setup();
    for (const u of ["a", "b"]) await put(env, auth, `${book}${u}.vcf`, card(u));
    const hrefs = [`${book}a.vcf`, `${book}b.vcf`, ...Array.from({ length: 498 }, (_, i) => `${book}a-${i + 2}.vcf`)];
    const res = await report(env, auth, "/dav/addressbooks/alice/", multiget(hrefs));
    expect(res.status).toBe(207);
    const doc = await xml(res);
    expect(doc.children.filter((c) => c.name === "response")).toHaveLength(500);
    const all = responses(doc);
    expect(all.get(`${book}a.vcf`)!.props.get(ADDR)!.text).toBe(card("a"));
    expect(all.get(`${book}b.vcf`)!.props.get(ADDR)!.text).toBe(card("b"));
    expect(all.get(`${book}a-2.vcf`)!.status).toContain("404");
  });

  it("does not return calendar objects named in an address book multiget", async () => {
    const { env, auth } = await setup();
    await put(env, auth, `${cal}e.ics`, event("e"), ics);
    const res = await report(env, auth, book, multiget([`${cal}e.ics`]));
    const body = await res.text();
    expect(body).not.toContain("BEGIN:VCALENDAR");
    expect(body).toContain("404");
  });

  it("is refused on a calendar, and calendar reports are refused on an address book", async () => {
    const { env, auth } = await setup();
    const cases: [string, string][] = [
      [cal, multiget([`${cal}e.ics`])],
      [book, `<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><D:getetag/></D:prop><D:href>${book}a.vcf</D:href></C:calendar-multiget>`],
      [book, `<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><D:getetag/></D:prop><C:filter><C:comp-filter name="VCALENDAR"/></C:filter></C:calendar-query>`],
    ];
    for (const [path, body] of cases) {
      const res = await report(env, auth, path, body);
      expect(res.status, body).toBe(403);
      expect(await res.text()).toContain("supported-report");
    }
  });
});

describe("sync-collection with address-data", () => {
  const run = async (env: AppEnv, auth: string, token: string) => {
    const res = await report(env, auth, book, sync(token), "0");
    expect(res.status).toBe(207);
    const doc = await xml(res);
    return { all: responses(doc), token: doc.children.find((c) => c.name === "sync-token")!.text };
  };

  it("returns every card with its body, then one change and one deletion", async () => {
    const { env, auth } = await setup();
    for (const f of FIXTURES) await put(env, auth, `${book}${f}`, text(f));
    const first = await run(env, auth, "");
    expect([...first.all.keys()].sort()).toEqual(FIXTURES.map((f) => `${book}${f}`).sort());
    for (const f of FIXTURES) expect(first.all.get(`${book}${f}`)!.props.get(ADDR)!.text).toBe(text(f));

    const changed = card("7B2A1F0C-5E3D-4B6A-9C11-0A1B2C3D4E5F", "NOTE:changed\r\n");
    await put(env, auth, `${book}apple-contact.vcf`, changed);
    expect((await call(env, "DELETE", `${book}davx5-contact.vcf`, { auth })).status).toBe(204);
    const second = await run(env, auth, first.token);
    expect(second.token).not.toBe(first.token);
    expect(second.all.size).toBe(2);
    expect(second.all.get(`${book}apple-contact.vcf`)!.props.get(ADDR)!.text).toBe(changed);
    expect(second.all.get(`${book}davx5-contact.vcf`)!.status).toContain("404");
  });

  it("streams 40 cards of 300 KB from R2", async () => {
    const { env, auth } = await setup();
    const photo = "PHOTO;ENCODING=b;TYPE=JPEG:" + "A".repeat(300 * 1024) + "\r\n";
    for (let i = 0; i < 40; i++) await put(env, auth, `${book}p${i}.vcf`, card(`p${i}`, photo));
    const inR2 = await env.DB.prepare("SELECT COUNT(*) AS n FROM objects WHERE body_r2_key IS NOT NULL").first<{ n: number }>();
    expect(inR2!.n).toBe(40);
    const first = await run(env, auth, "");
    expect(first.all.size).toBe(40);
    for (let i = 0; i < 40; i++) expect(first.all.get(`${book}p${i}.vcf`)!.props.get(ADDR)!.text).toBe(card(`p${i}`, photo));
  });
});

describe("streamed multistatus", () => {
  async function* each(nodes: XNode[]) {
    for (const n of nodes) yield n;
  }

  it("writes the bytes multistatus() would", async () => {
    const odd = "http://example.com/ns";
    const part = (i: number) =>
      d("response", [d("href", `/x/${i}`), d("propstat", [d("prop", [el(odd, "thing", `v${i}\r\n<&>`), { ns: "", name: "", raw: `<y:z xmlns:y="urn:y"/>` }]), d("status", "HTTP/1.1 200 OK")])]);
    const head = [statusResponse("/missing", 404)];
    const parts = Array.from({ length: 300 }, (_, i) => part(i));
    const tail = [d("sync-token", "tok")];
    const streamed = await streamMultistatus(head, each(parts), tail);
    expect(streamed.status).toBe(207);
    expect(await streamed.text()).toBe(serialize(multistatus([...head, ...parts], tail)));
    expect(await (await streamMultistatus([], each([]))).text()).toBe(serialize(multistatus([])));
  });

  it("declares a namespace first used after the first part where it is used", async () => {
    const parts = [d("response", [d("href", "/a")]), d("response", [d("href", "/b"), el("urn:late", "late", "x")])];
    const doc = parseXml(await (await streamMultistatus([], each(parts))).text());
    expect(doc.children[1]!.children.find((c) => c.name === "late")!.ns).toBe("urn:late");
    expect(doc.ns).toBe(NS.DAV);
  });

  it("is byte-identical to the non-streamed calendar-multiget response", async () => {
    const { env } = makeEnv();
    const { auth } = await userWithPassword(env);
    await put(env, auth, `${cal}a.ics`, event("a"), ics);
    await put(env, auth, `${cal}b.ics`, event("b"), ics);
    const res = await report(
      env,
      auth,
      cal,
      `<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><D:getetag/><C:calendar-data/></D:prop>
        <D:href>/dav/calendars/alice/calendar/a.ics</D:href>
        <D:href>/elsewhere/x.ics</D:href>
        <D:href>https://cal.example.com/dav/calendars/alice/calendar/b.ics</D:href>
        <D:href>/dav/calendars/alice/calendar/missing.ics</D:href>
      </C:calendar-multiget>`,
    );
    expect(res.status).toBe(207);
    // captured from the non-streamed implementation before Task 8
    expect(await res.text()).toBe(CALENDAR_MULTIGET_BEFORE);
  });

  it("is byte-identical when the first streamed response is a 404", async () => {
    const { env } = makeEnv();
    const { auth } = await userWithPassword(env);
    await put(env, auth, `${cal}a.ics`, event("a"), ics);
    await put(env, auth, `${cal}b.ics`, event("b"), ics);
    const calReport = (body: string, depth = "1") => report(env, auth, cal, body, depth);
    const mg = await calReport(
      `<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><D:getetag/><C:calendar-data/></D:prop><D:href>${cal}missing.ics</D:href><D:href>${cal}a.ics</D:href></C:calendar-multiget>`,
    );
    expect(await mg.text()).toBe(BEFORE_MISSING_FIRST);

    const calSync = (token: string) =>
      `<D:sync-collection xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:sync-token>${token}</D:sync-token><D:sync-level>1</D:sync-level><D:prop><D:getetag/><C:calendar-data/></D:prop></D:sync-collection>`;
    const init = await (await calReport(calSync(""), "0")).text();
    const token = /<d:sync-token>([^<]*)</.exec(init)![1]!;
    // the capture ran with collection id 1; ids here depend on test order
    const collectionId = /^urn:caldav-cloudflare:sync:(\d+):3$/.exec(token)![1]!;
    // the deletion has the lower revision, so it is the first response
    await call(env, "DELETE", `${cal}a.ics`, { auth });
    await put(env, auth, `${cal}c.ics`, event("c"), ics);
    expect(await (await calReport(calSync(token), "0")).text()).toBe(
      BEFORE_DELETION_FIRST.replace("urn:caldav-cloudflare:sync:1:5", `urn:caldav-cloudflare:sync:${collectionId}:5`),
    );
  });
});

// captured from da1f6d2 (before Task 8)
const BEFORE_MISSING_FIRST =
  "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<d:multistatus xmlns:d=\"DAV:\" xmlns:c=\"urn:ietf:params:xml:ns:caldav\"><d:response><d:href>/dav/calendars/alice/calendar/missing.ics</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response><d:response><d:href>/dav/calendars/alice/calendar/a.ics</d:href><d:propstat><d:prop><d:getetag>&quot;6f1ce8130fd930c3cedf9cde5805d2c0&quot;</d:getetag><c:calendar-data>BEGIN:VCALENDAR&#13;\nVERSION:2.0&#13;\nPRODID:-//test//EN&#13;\nBEGIN:VEVENT&#13;\nUID:a&#13;\nDTSTAMP:20261016T000000Z&#13;\nDTSTART:20261020T100000Z&#13;\nDTEND:20261020T110000Z&#13;\nSUMMARY:Event a&#13;\nEND:VEVENT&#13;\nEND:VCALENDAR&#13;\n</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>";
const BEFORE_DELETION_FIRST =
  "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<d:multistatus xmlns:d=\"DAV:\" xmlns:c=\"urn:ietf:params:xml:ns:caldav\"><d:response><d:href>/dav/calendars/alice/calendar/a.ics</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response><d:response><d:href>/dav/calendars/alice/calendar/c.ics</d:href><d:propstat><d:prop><d:getetag>&quot;dd21ea99344d27bfe9831b5722e072af&quot;</d:getetag><c:calendar-data>BEGIN:VCALENDAR&#13;\nVERSION:2.0&#13;\nPRODID:-//test//EN&#13;\nBEGIN:VEVENT&#13;\nUID:c&#13;\nDTSTAMP:20261016T000000Z&#13;\nDTSTART:20261020T100000Z&#13;\nDTEND:20261020T110000Z&#13;\nSUMMARY:Event c&#13;\nEND:VEVENT&#13;\nEND:VCALENDAR&#13;\n</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:sync-token>urn:caldav-cloudflare:sync:1:5</d:sync-token></d:multistatus>";
const CALENDAR_MULTIGET_BEFORE =
  "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<d:multistatus xmlns:d=\"DAV:\" xmlns:c=\"urn:ietf:params:xml:ns:caldav\"><d:response><d:href>/elsewhere/x.ics</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response><d:response><d:href>/dav/calendars/alice/calendar/a.ics</d:href><d:propstat><d:prop><d:getetag>&quot;6f1ce8130fd930c3cedf9cde5805d2c0&quot;</d:getetag><c:calendar-data>BEGIN:VCALENDAR&#13;\nVERSION:2.0&#13;\nPRODID:-//test//EN&#13;\nBEGIN:VEVENT&#13;\nUID:a&#13;\nDTSTAMP:20261016T000000Z&#13;\nDTSTART:20261020T100000Z&#13;\nDTEND:20261020T110000Z&#13;\nSUMMARY:Event a&#13;\nEND:VEVENT&#13;\nEND:VCALENDAR&#13;\n</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>/dav/calendars/alice/calendar/b.ics</d:href><d:propstat><d:prop><d:getetag>&quot;a1ea47592a786d305801158935a7e5a1&quot;</d:getetag><c:calendar-data>BEGIN:VCALENDAR&#13;\nVERSION:2.0&#13;\nPRODID:-//test//EN&#13;\nBEGIN:VEVENT&#13;\nUID:b&#13;\nDTSTAMP:20261016T000000Z&#13;\nDTSTART:20261020T100000Z&#13;\nDTEND:20261020T110000Z&#13;\nSUMMARY:Event b&#13;\nEND:VEVENT&#13;\nEND:VCALENDAR&#13;\n</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>/dav/calendars/alice/calendar/missing.ics</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response></d:multistatus>";
