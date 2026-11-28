import { describe, expect, it } from "vitest";
import { IfSyntaxError, evaluateIf, ifMatch, ifNoneMatch, parseIf } from "@krugerm/dav";

const BASE = "https://h/";
const parse = (h: string) => parseIf(h, BASE);
const etags = (m: Record<string, string>) => (p: string) => m[p] ?? null;

describe("parseIf", () => {
  it("desktop If header on chunk MOVE", () => {
    const l = parse('<https://h/remote.php/dav/files/u/a.txt> (["abc123"])');
    expect(l).toEqual([{ resource: "/remote.php/dav/files/u/a.txt", conditions: [{ not: false, etag: '"abc123"' }] }]);
    expect(evaluateIf(l, "/x", (p) => (p === "/remote.php/dav/files/u/a.txt" ? '"abc123"' : null))).toBe(true);
  });

  it("RFC 4918 10.4.6: tagged list with a state token and an etag", () => {
    const l = parse('<https://h/resource1> (<urn:uuid:181d4fae-7d8c-11d0-a765-00a0c91e6bf2> [W/"I am an ETag"]) ([W/"I am another ETag"])');
    expect(l).toEqual([
      { resource: "/resource1", conditions: [{ not: false, token: "urn:uuid:181d4fae-7d8c-11d0-a765-00a0c91e6bf2" }, { not: false, etag: 'W/"I am an ETag"' }] },
      { resource: "/resource1", conditions: [{ not: false, etag: 'W/"I am another ETag"' }] },
    ]);
  });

  it("RFC 4918 10.4.7: Not with a token, or a second token", () => {
    const l = parse("(Not <urn:uuid:181d4fae-7d8c-11d0-a765-00a0c91e6bf2> <urn:uuid:58f202ac-22cf-11d1-b12d-002035b29092>)");
    expect(l).toEqual([
      {
        resource: null,
        conditions: [
          { not: true, token: "urn:uuid:181d4fae-7d8c-11d0-a765-00a0c91e6bf2" },
          { not: false, token: "urn:uuid:58f202ac-22cf-11d1-b12d-002035b29092" },
        ],
      },
    ]);
  });

  it("RFC 4918 10.4.9: untagged lists, ORed, one with Not and an etag", () => {
    const l = parse('(<urn:uuid:a>) (Not <DAV:no-lock> ["x"])');
    expect(l).toHaveLength(2);
    expect(l[1]).toEqual({ resource: null, conditions: [{ not: true, token: "DAV:no-lock" }, { not: false, etag: '"x"' }] });
  });

  it("RFC 4918 10.4.10: two tagged resources", () => {
    const l = parse("<https://h/specs/rfc2518.doc> (<urn:a>) <https://h/other> (<urn:b>)");
    expect(l.map((x) => x.resource)).toEqual(["/specs/rfc2518.doc", "/other"]);
  });

  it("absolute paths, percent-decoding and opaquelocktoken", () => {
    const l = parse("</remote.php/dav/files/u/a%20b.txt> (<opaquelocktoken:abc>)");
    expect(l).toEqual([{ resource: "/remote.php/dav/files/u/a b.txt", conditions: [{ not: false, token: "opaquelocktoken:abc" }] }]);
  });

  it("a tag for another origin keeps an empty resource that no path matches", () => {
    expect(parse('<https://elsewhere/x> (["a"])')).toEqual([{ resource: "", conditions: [{ not: false, etag: '"a"' }] }]);
  });

  it.each(["", "   ", "(", "()", "(Not)", '(["a")', "(<urn:a)", "<http://h/x>", "garbage", '(["a"]) x', "(<>)"])("malformed %j throws IfSyntaxError", (h) => {
    expect(() => parse(h)).toThrow(IfSyntaxError);
  });
});

describe("evaluateIf", () => {
  const get = etags({ "/a": '"1"', "/b": '"2"' });
  it("untagged lists apply to the request path", () => {
    expect(evaluateIf(parse('(["1"])'), "/a", get)).toBe(true);
    expect(evaluateIf(parse('(["1"])'), "/b", get)).toBe(false);
  });
  it("tagged lists apply to their own resource", () => {
    expect(evaluateIf(parse('</b> (["2"])'), "/a", get)).toBe(true);
  });
  it("AND within a list, OR across lists", () => {
    expect(evaluateIf(parse('(["1"] ["9"])'), "/a", get)).toBe(false);
    expect(evaluateIf(parse('(["9"]) (["1"])'), "/a", get)).toBe(true);
  });
  it("Not negates an etag; a missing resource has no etag", () => {
    expect(evaluateIf(parse('(Not ["9"])'), "/a", get)).toBe(true);
    expect(evaluateIf(parse('(Not ["1"])'), "/a", get)).toBe(false);
    expect(evaluateIf(parse('(["1"])'), "/missing", get)).toBe(false);
  });
  it("lock tokens are never satisfied, so Not <token> is", () => {
    expect(evaluateIf(parse("(<urn:uuid:x>)"), "/a", get)).toBe(false);
    expect(evaluateIf(parse("(Not <urn:uuid:x>)"), "/a", get)).toBe(true);
    expect(evaluateIf(parse('(Not <urn:uuid:x> ["1"])'), "/a", get)).toBe(true);
  });
  it("strips one trailing slash from tag and request paths, keeping the root", () => {
    const g = etags({ "/a/folder": '"e"', "/": '"r"' });
    expect(evaluateIf(parse('<https://h/a/folder/> (["e"])'), "/x", g)).toBe(true);
    expect(evaluateIf(parse('(["e"])'), "/a/folder/", g)).toBe(true);
    expect(evaluateIf(parse('</> (["r"])'), "/x", g)).toBe(true);
  });
  it("a list tagged with a foreign origin never holds, even with Not", () => {
    expect(evaluateIf(parse('<https://elsewhere/x> (["a"])'), "/a", get)).toBe(false);
    expect(evaluateIf(parse('<https://elsewhere/x> (Not ["a"])'), "/a", get)).toBe(false);
    expect(evaluateIf(parse("<https://elsewhere/x> (Not <urn:t>)"), "/a", get)).toBe(false);
    expect(evaluateIf(parse('<https://elsewhere/x> (Not ["a"]) <https://h/a> (["1"])'), "/q", get)).toBe(true);
  });
  it("weak etags never equal strong ones", () => {
    expect(evaluateIf(parse('([W/"1"])'), "/a", get)).toBe(false);
    expect(evaluateIf(parse('(["1"])'), "/w", etags({ "/w": 'W/"1"' }))).toBe(false);
    expect(evaluateIf(parse('([W/"1"])'), "/w", etags({ "/w": 'W/"1"' }))).toBe(false);
  });
});

describe("ifMatch", () => {
  it("null header holds", () => expect(ifMatch(null, null)).toBe(true));
  it("* needs an existing resource", () => {
    expect(ifMatch("*", null)).toBe(false);
    expect(ifMatch("*", '"a"')).toBe(true);
  });
  it("lists compare strongly", () => {
    expect(ifMatch('"a", "b"', '"b"')).toBe(true);
    expect(ifMatch('"a", "b"', '"c"')).toBe(false);
    expect(ifMatch('"a"', null)).toBe(false);
    expect(ifMatch('W/"a"', '"a"')).toBe(false);
    expect(ifMatch('W/"a"', 'W/"a"')).toBe(false);
  });
});

describe("ifNoneMatch", () => {
  it("null header holds", () => expect(ifNoneMatch(null, '"a"')).toBe(true));
  it("* holds only when the resource does not exist", () => {
    expect(ifNoneMatch("*", null)).toBe(true);
    expect(ifNoneMatch("*", '"a"')).toBe(false);
  });
  it("lists hold when none match, by weak comparison", () => {
    expect(ifNoneMatch('"a", "b"', '"c"')).toBe(true);
    expect(ifNoneMatch('"a", "b"', '"b"')).toBe(false);
    expect(ifNoneMatch('W/"a"', '"a"')).toBe(false);
    expect(ifNoneMatch('"a"', null)).toBe(true);
  });
});
