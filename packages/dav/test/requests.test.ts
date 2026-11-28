import { describe, expect, it } from "vitest";
import {
  NS,
  XmlParseError,
  parseDepth,
  parseDestination,
  parseOverwrite,
  parsePropfind,
  parseProppatch,
  parseXml,
} from "@krugerm/dav";

const dav = (inner: string, root = "propfind") => parseXml(`<d:${root} xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">${inner}</d:${root}>`);

describe("parsePropfind", () => {
  it("prop lists Clark keys in document order", () => {
    expect(parsePropfind(dav("<d:prop><d:getetag/><oc:fileid/><d:getlastmodified/></d:prop>"))).toEqual({
      kind: "prop",
      keys: ["{DAV:}getetag", "{http://owncloud.org/ns}fileid", "{DAV:}getlastmodified"],
    });
  });
  it("allprop, with and without include", () => {
    expect(parsePropfind(dav("<d:allprop/>"))).toEqual({ kind: "allprop", include: [] });
    expect(parsePropfind(dav("<d:allprop/><d:include><oc:size/></d:include>"))).toEqual({
      kind: "allprop",
      include: ["{http://owncloud.org/ns}size"],
    });
  });
  it("propname", () => {
    expect(parsePropfind(dav("<d:propname/>"))).toEqual({ kind: "propname" });
  });
  it("null body is allprop", () => {
    expect(parsePropfind(null)).toEqual({ kind: "allprop", include: [] });
  });
  it("wrong root, several modes, or no mode throw XmlParseError", () => {
    expect(() => parsePropfind(dav("<d:prop/>", "propertyupdate"))).toThrow(XmlParseError);
    expect(() => parsePropfind(dav("<d:prop/><d:allprop/>"))).toThrow(XmlParseError);
    expect(() => parsePropfind(dav(""))).toThrow(XmlParseError);
  });
});

describe("parseProppatch", () => {
  it("keeps document order of set and remove", () => {
    const ops = parseProppatch(
      dav(
        `<d:set><d:prop><oc:a>1</oc:a><oc:b>2</oc:b></d:prop></d:set>
         <d:remove><d:prop><oc:c/></d:prop></d:remove>
         <d:set><d:prop><oc:d>4</oc:d></d:prop></d:set>`,
        "propertyupdate",
      ),
    );
    expect(ops.map((o) => [o.op, o.key])).toEqual([
      ["set", "{http://owncloud.org/ns}a"],
      ["set", "{http://owncloud.org/ns}b"],
      ["remove", "{http://owncloud.org/ns}c"],
      ["set", "{http://owncloud.org/ns}d"],
    ]);
    const first = ops[0]!;
    expect(first.op === "set" && first.value.text).toBe("1");
    expect(first.op === "set" && first.value.ns).toBe("http://owncloud.org/ns");
  });
  it("ignores unknown children and throws on a wrong root", () => {
    expect(parseProppatch(dav(`<d:other/>`, "propertyupdate"))).toEqual([]);
    expect(() => parseProppatch(dav("<d:set/>", "propfind"))).toThrow(XmlParseError);
    expect(NS.DAV).toBe("DAV:");
  });
});

describe("parseDepth", () => {
  const all = ["0", "1", "infinity"] as const;
  it("absent uses the fallback, values are trimmed and case-insensitive", () => {
    expect(parseDepth(null, [...all], "1")).toBe("1");
    expect(parseDepth(" 0 ", [...all], "1")).toBe("0");
    expect(parseDepth("Infinity", [...all], "1")).toBe("infinity");
  });
  it("a value outside the allowed list, or garbage, is null", () => {
    expect(parseDepth("infinity", ["0", "1"], "1")).toBeNull();
    expect(parseDepth("2", [...all], "1")).toBeNull();
  });
});

describe("parseDestination", () => {
  it("full URL and absolute path decode to a path", () => {
    expect(parseDestination("https://h/remote.php/dav/files/u/a%20b.txt", "https://h/")).toBe("/remote.php/dav/files/u/a b.txt");
    expect(parseDestination("/remote.php/dav/files/u/x", "https://h/")).toBe("/remote.php/dav/files/u/x");
  });
  it("absent, unparsable and other-origin are null", () => {
    expect(parseDestination(null, "https://h/")).toBeNull();
    expect(parseDestination("https://other/x", "https://h/")).toBeNull();
    expect(parseDestination("/a/%E0%A4%A", "https://h/")).toBeNull();
  });
});

describe("parseOverwrite", () => {
  it("T, F, absent, garbage", () => {
    expect(parseOverwrite(null)).toBe(true);
    expect(parseOverwrite("T")).toBe(true);
    expect(parseOverwrite("F")).toBe(false);
    expect(parseOverwrite("x")).toBeNull();
  });
});
