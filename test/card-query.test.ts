import { env as testEnv } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../src/env";
import { parseXml } from "../src/dav/xml";
import { evaluateCard, parseCardFilter } from "../src/vcard/filter";
import { call, makeEnv, responses, userWithPassword, xml } from "./helpers";

const text = (name: string) => new TextDecoder().decode(Uint8Array.from(atob(testEnv.FIXTURES[name]!), (c) => c.charCodeAt(0)));
const vcf = { "Content-Type": "text/vcard; charset=utf-8" };
const book = "/dav/addressbooks/alice/contacts/";
const cal = "/dav/calendars/alice/calendar/";
const NSDECL = `xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"`;
const ADDR = "{urn:ietf:params:xml:ns:carddav}address-data";

const card = (uid: string, lines = "", fn = uid) => `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:${fn}\r\n${lines}END:VCARD\r\n`;

async function setup() {
  const { env } = makeEnv();
  const { auth } = await userWithPassword(env);
  expect((await call(env, "PROPFIND", book, { auth, headers: { Depth: "0" } })).status).toBe(207);
  return { env, auth };
}

async function put(env: AppEnv, auth: string, name: string, body: string) {
  const res = await call(env, "PUT", `${book}${name}`, { auth, headers: vcf, body });
  expect(res.status, `PUT ${name}`).toBeLessThan(300);
}

const query = (env: AppEnv, auth: string, filter: string, extra = "", path = book, props = "<D:getetag/>") =>
  call(env, "REPORT", path, {
    auth,
    headers: { Depth: "1", "Content-Type": "application/xml" },
    body: `<C:addressbook-query ${NSDECL}><D:prop>${props}</D:prop>${filter}${extra}</C:addressbook-query>`,
  });

const names = async (res: Response) => {
  expect(res.status).toBe(207);
  return [...responses(await xml(res)).keys()].map((h) => h.slice(book.length)).sort();
};

const pf = (name: string, inner = "", attrs = "") => `<C:prop-filter name="${name}"${attrs}>${inner}</C:prop-filter>`;
const tm = (value: string, attrs = "") => `<C:text-match ${attrs}>${value}</C:text-match>`;
const filter = (inner: string, attrs = "") => `<C:filter${attrs}>${inner}</C:filter>`;

describe("addressbook-query", () => {
  it("folds case and accents' case with i;unicode-casemap by default", async () => {
    const { env, auth } = await setup();
    await put(env, auth, "a.vcf", card("a", "", "Ünal Yılmaz"));
    await put(env, auth, "b.vcf", card("b", "", "Someone Else"));
    expect(await names(await query(env, auth, filter(pf("FN", tm("ünal")))))).toEqual(["a.vcf"]);
    expect(await names(await query(env, auth, filter(pf("FN", tm("ÜNAL")))))).toEqual(["a.vcf"]);
  });

  it("matches a grouped property by its name", async () => {
    const { env, auth } = await setup();
    await put(env, auth, "a.vcf", card("a", "item1.EMAIL;type=INTERNET:grouped@example.com\r\n"));
    await put(env, auth, "b.vcf", card("b", "EMAIL:other@example.com\r\n"));
    expect(await names(await query(env, auth, filter(pf("EMAIL", tm("grouped")))))).toEqual(["a.vcf"]);
    expect(await names(await query(env, auth, filter(pf("email", tm("EXAMPLE.com")))))).toEqual(["a.vcf", "b.vcf"]);
  });

  it("combines prop-filters with anyof by default and allof on request", async () => {
    const { env, auth } = await setup();
    await put(env, auth, "a.vcf", card("a", "EMAIL:ann@example.com\r\n", "Ann"));
    await put(env, auth, "b.vcf", card("b", "EMAIL:bob@example.com\r\n", "Bob"));
    const two = pf("FN", tm("ann")) + pf("EMAIL", tm("bob"));
    expect(await names(await query(env, auth, filter(two)))).toEqual(["a.vcf", "b.vcf"]);
    expect(await names(await query(env, auth, filter(two, ` test="allof"`)))).toEqual([]);
    const both = pf("FN", tm("ann")) + pf("EMAIL", tm("ann@"));
    expect(await names(await query(env, auth, filter(both, ` test="allof"`)))).toEqual(["a.vcf"]);
  });

  it("combines conditions inside a prop-filter with anyof or allof", async () => {
    const { env, auth } = await setup();
    await put(env, auth, "a.vcf", card("a", "", "Ann Smith"));
    const conds = tm("ann") + tm("jones");
    expect(await names(await query(env, auth, filter(pf("FN", conds))))).toEqual(["a.vcf"]);
    expect(await names(await query(env, auth, filter(pf("FN", conds, ` test="allof"`))))).toEqual([]);
  });

  it("supports each match type", async () => {
    const { env, auth } = await setup();
    await put(env, auth, "a.vcf", card("a", "", "Ann Smith"));
    const q = (value: string, type: string) => query(env, auth, filter(pf("FN", tm(value, `match-type="${type}"`))));
    expect(await names(await q("ann smith", "equals"))).toEqual(["a.vcf"]);
    expect(await names(await q("ann", "equals"))).toEqual([]);
    expect(await names(await q("mit", "contains"))).toEqual(["a.vcf"]);
    expect(await names(await q("ann", "starts-with"))).toEqual(["a.vcf"]);
    expect(await names(await q("smith", "starts-with"))).toEqual([]);
    expect(await names(await q("smith", "ends-with"))).toEqual(["a.vcf"]);
    expect(await names(await q("ann", "ends-with"))).toEqual([]);
  });

  it("supports each collation", async () => {
    const { env, auth } = await setup();
    await put(env, auth, "a.vcf", card("a", "", "Ünal Smith"));
    const q = (value: string, collation: string) => query(env, auth, filter(pf("FN", tm(value, `collation="${collation}"`))));
    expect(await names(await q("SMITH", "i;ascii-casemap"))).toEqual(["a.vcf"]);
    // ascii-casemap leaves non-ASCII letters alone
    expect(await names(await q("ünal", "i;ascii-casemap"))).toEqual([]);
    expect(await names(await q("Ünal", "i;ascii-casemap"))).toEqual(["a.vcf"]);
    expect(await names(await q("Smith", "i;octet"))).toEqual(["a.vcf"]);
    expect(await names(await q("smith", "i;octet"))).toEqual([]);
    expect(await names(await q("ÜNAL", "i;unicode-casemap"))).toEqual(["a.vcf"]);
  });

  it("negate-condition inverts a text-match", async () => {
    const { env, auth } = await setup();
    await put(env, auth, "a.vcf", card("a", "", "Ann"));
    await put(env, auth, "b.vcf", card("b", "", "Bob"));
    expect(await names(await query(env, auth, filter(pf("FN", tm("ann", `negate-condition="yes"`)))))).toEqual(["b.vcf"]);
    expect(await names(await query(env, auth, filter(pf("FN", tm("ann", `negate-condition="no"`)))))).toEqual(["a.vcf"]);
  });

  it("is-not-defined matches cards without the property", async () => {
    const { env, auth } = await setup();
    await put(env, auth, "a.vcf", card("a", "NICKNAME:Annie\r\n"));
    await put(env, auth, "b.vcf", card("b"));
    expect(await names(await query(env, auth, filter(pf("NICKNAME", "<C:is-not-defined/>"))))).toEqual(["b.vcf"]);
    // a prop-filter with no conditions matches cards that have the property
    expect(await names(await query(env, auth, filter(pf("NICKNAME"))))).toEqual(["a.vcf"]);
  });

  it("param-filter matches a parameter value, or its absence", async () => {
    const { env, auth } = await setup();
    await put(env, auth, "a.vcf", card("a", "TEL;TYPE=WORK,VOICE:+41 1\r\n"));
    await put(env, auth, "b.vcf", card("b", "TEL;TYPE=HOME:+41 2\r\n"));
    await put(env, auth, "c.vcf", card("c", "TEL:+41 3\r\n"));
    const typeWork = `<C:param-filter name="TYPE">${tm("work")}</C:param-filter>`;
    expect(await names(await query(env, auth, filter(pf("TEL", typeWork))))).toEqual(["a.vcf"]);
    const noType = `<C:param-filter name="TYPE"><C:is-not-defined/></C:param-filter>`;
    expect(await names(await query(env, auth, filter(pf("TEL", noType))))).toEqual(["c.vcf"]);
    const hasType = `<C:param-filter name="TYPE"/>`;
    expect(await names(await query(env, auth, filter(pf("TEL", hasType))))).toEqual(["a.vcf", "b.vcf"]);
  });

  it("returns address-data byte for byte and the requested props", async () => {
    const { env, auth } = await setup();
    await put(env, auth, "a.vcf", text("apple-contact.vcf"));
    const res = await query(env, auth, filter(pf("FN", tm("a"))), "", book, `<D:getetag/><C:address-data/>`);
    const r = responses(await xml(res)).get(`${book}a.vcf`)!;
    expect(r.props.get(ADDR)!.text).toBe(text("apple-contact.vcf"));
    expect(r.props.get("{DAV:}getetag")!.text).toMatch(/"/);
  });

  it("an empty filter matches every card", async () => {
    const { env, auth } = await setup();
    await put(env, auth, "a.vcf", card("a"));
    await put(env, auth, "b.vcf", card("b"));
    expect(await names(await query(env, auth, filter("")))).toEqual(["a.vcf", "b.vcf"]);
  });

  it("limit/nresults returns the first matches by name plus a 507 for the request URI", async () => {
    const { env, auth } = await setup();
    for (const n of ["e", "b", "d", "a", "c"]) await put(env, auth, `${n}.vcf`, card(n, "", "Match"));
    const limit = `<C:limit><C:nresults>2</C:nresults></C:limit>`;
    const res = await query(env, auth, filter(pf("FN", tm("match"))), limit);
    expect(res.status).toBe(207);
    const all = responses(await xml(res));
    expect([...all.keys()].sort()).toEqual([book, `${book}a.vcf`, `${book}b.vcf`]);
    expect(all.get(book)!.status).toContain("507");
    // exactly N matches is not truncated
    const exact = await query(env, auth, filter(pf("FN", tm("match"))), `<C:limit><C:nresults>5</C:nresults></C:limit>`);
    expect((await names(exact)).length).toBe(5);
  });

  it("refuses an unknown collation with supported-collation", async () => {
    const { env, auth } = await setup();
    const res = await query(env, auth, filter(pf("FN", tm("a", `collation="i;nope"`))));
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toContain("supported-collation");
    expect(body).toContain("urn:ietf:params:xml:ns:carddav");
  });

  it("refuses an unknown filter element, match-type or malformed filter with supported-filter", async () => {
    const { env, auth } = await setup();
    for (const f of [
      filter(`<C:bogus/>`),
      filter(pf("FN", `<C:bogus/>`)),
      filter(pf("FN", tm("a", `match-type="regex"`))),
      filter(tm("a")),
      filter(pf("FN", tm("a")), ` test="sometimes"`),
      "",
    ]) {
      const res = await query(env, auth, f);
      expect(res.status, f).toBe(403);
      expect(await res.text(), f).toContain("supported-filter");
    }
  });

  it("is not a calendar report, nor offered on the home", async () => {
    const { env, auth } = await setup();
    const onCal = await query(env, auth, filter(""), "", cal);
    expect(onCal.status).toBe(403);
    expect(await onCal.text()).toContain("supported-report");
    const onHome = await query(env, auth, filter(""), "", "/dav/addressbooks/alice/");
    expect(onHome.status).toBe(403);
    expect(await onHome.text()).toContain("supported-report");
  });

  it("matches a card with corrupt photo data and a query naming PHOTO still sees it", async () => {
    const { env, auth } = await setup();
    const photo = "PHOTO;ENCODING=b;TYPE=JPEG:@@@not base64!!\r\n";
    await put(env, auth, "a.vcf", card("a", photo, "Photo Person"));
    await put(env, auth, "b.vcf", card("b", "", "Plain"));
    expect(await names(await query(env, auth, filter(pf("FN", tm("photo")))))).toEqual(["a.vcf"]);
    expect(await names(await query(env, auth, filter(pf("PHOTO"))))).toEqual(["a.vcf"]);
    expect(await names(await query(env, auth, filter(pf("PHOTO", "<C:is-not-defined/>"))))).toEqual(["b.vcf"]);
  });

  it("includes a card whose evaluation throws, as calendar-query does", () => {
    // no card text makes the line parser or matcher throw, and the report's module graph can't be
    // stubbed from a test, so the failing evaluator is passed in
    const f = parseCardFilter(parseXml(`<C:filter ${NSDECL}>${pf("FN", tm("zzz"))}</C:filter>`));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(evaluateCard(f, card("a"), "a.vcf")).toBe(false);
      expect(
        evaluateCard(f, card("a"), "a.vcf", () => {
          throw new Error("boom");
        }),
      ).toBe(true);
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });

  it("a card with two EMAILs matches on either, and negate-condition reads per value", async () => {
    const { env, auth } = await setup();
    await put(env, auth, "a.vcf", card("a", "EMAIL:a@x\r\nEMAIL:b@y\r\n"));
    expect(await names(await query(env, auth, filter(pf("EMAIL", tm("a@x")))))).toEqual(["a.vcf"]);
    // b@y does not contain a@x, so the negated condition holds for that value
    expect(await names(await query(env, auth, filter(pf("EMAIL", tm("a@x", `negate-condition="yes"`)))))).toEqual(["a.vcf"]);
  });

  it("allof in a prop-filter needs one occurrence to satisfy the text-match and the param-filter", async () => {
    const { env, auth } = await setup();
    await put(env, auth, "a.vcf", card("a", "TEL;TYPE=WORK:+41 111\r\n"));
    await put(env, auth, "b.vcf", card("b", "TEL;TYPE=HOME:+41 111\r\n"));
    await put(env, auth, "c.vcf", card("c", "TEL;TYPE=WORK:+41 999\r\nTEL;TYPE=HOME:+41 111\r\n"));
    const conds = tm("111") + `<C:param-filter name="TYPE">${tm("work")}</C:param-filter>`;
    expect(await names(await query(env, auth, filter(pf("TEL", conds, ` test="allof"`))))).toEqual(["a.vcf"]);
    expect(await names(await query(env, auth, filter(pf("TEL", conds))))).toEqual(["a.vcf", "b.vcf", "c.vcf"]);
  });

  it("refuses is-not-defined mixed with other children, and a non-integer nresults", async () => {
    const { env, auth } = await setup();
    const mixed = await query(env, auth, filter(pf("FN", `<C:is-not-defined/>${tm("a")}`)));
    expect(mixed.status).toBe(403);
    expect(await mixed.text()).toContain("supported-filter");
    for (const n of ["1.5", "abc", "0", ""]) {
      const res = await query(env, auth, filter(""), `<C:limit><C:nresults>${n}</C:nresults></C:limit>`);
      expect(res.status, `nresults ${n}`).toBe(400);
    }
  });

  it("splits a load batch by bytes before 50 cards and still returns every match", async () => {
    const { env, auth } = await setup();
    // 6 cards of about 900 KB each: over the 4 MB batch limit after 4 cards
    const pad = `NOTE:${"x".repeat(900 * 1024)}\r\n`;
    for (let i = 0; i < 6; i++) await put(env, auth, `big${i}.vcf`, card(`big${i}`, pad, i === 5 ? "Other" : "Match"));
    const res = await query(env, auth, filter(pf("FN", tm("match"))), "", book, `<D:getetag/><C:address-data/>`);
    expect(res.status).toBe(207);
    const all = responses(await xml(res));
    expect([...all.keys()].sort()).toEqual([0, 1, 2, 3, 4].map((i) => `${book}big${i}.vcf`));
  });

  it("returns the stored bytes in the raw response, CRLF included", async () => {
    const { env, auth } = await setup();
    const stored = card("raw", "NOTE:a < b & \"c\"\r\nEMAIL:raw@example.com\r\n", "Raw & <Card>");
    await put(env, auth, "raw.vcf", stored);
    const res = await query(env, auth, filter(pf("EMAIL", tm("raw@"))), "", book, `<C:address-data/>`);
    const raw = await res.text();
    const m = /<(\w+:)?address-data[^>]*>([\s\S]*?)<\/(\w+:)?address-data>/.exec(raw);
    expect(m).not.toBeNull();
    const decoded = m![2]!
      .replace(/&#13;|&#xD;|&#xd;/g, "\r")
      .replace(/&#10;|&#xA;|&#xa;/g, "\n")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, "&");
    expect(decoded).toBe(stored);
  });

  it("evaluates more cards than one load batch", async () => {
    const { env, auth } = await setup();
    for (let i = 0; i < 60; i++) await put(env, auth, `c${String(i).padStart(2, "0")}.vcf`, card(`c${i}`, "", i % 2 ? "odd" : "even"));
    expect((await names(await query(env, auth, filter(pf("FN", tm("odd")))))).length).toBe(30);
  });
});
