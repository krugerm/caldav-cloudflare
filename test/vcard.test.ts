import { env as testEnv } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { InvalidCard, indexCard, parseCardProperties } from "../src/vcard/card";

const bytes = (name: string) => Uint8Array.from(atob(testEnv.FIXTURES[name]!), (c) => c.charCodeAt(0));
const fixture = (name: string) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes(name));

const wrap = (...lines: string[]) => lines.join("\r\n") + "\r\n";

function invalid(text: string) {
  try {
    indexCard(text);
  } catch (e) {
    expect(e).toBeInstanceOf(InvalidCard);
    expect((e as InvalidCard).precondition).toBe("valid-address-data");
    return;
  }
  throw new Error("indexCard accepted the card");
}

describe("indexCard", () => {
  const cases: [string, string, "3.0" | "4.0"][] = [
    ["apple-contact.vcf", "7B2A1F0C-5E3D-4B6A-9C11-0A1B2C3D4E5F", "3.0"],
    ["apple-group.vcf", "A0A0A0A0-B1B1-4C2C-8D3D-E4E4E4E4E4E4", "3.0"],
    ["davx5-contact.vcf", "b3c9d1e2-7f40-4a55-8b6c-2d1e0f9a8b7c", "3.0"],
    ["thunderbird-contact.vcf", "f1e2d3c4-b5a6-4978-8a9b-0c1d2e3f4a5b", "4.0"],
    ["vcard4-group.vcf", "0d9c8b7a-6f5e-4d3c-8b2a-1f0e9d8c7b6a", "4.0"],
    ["photo-1mb.vcf", "c0ffee00-1111-4222-8333-444455556666", "3.0"],
    ["bom.vcf", "bom-0001", "3.0"],
    ["lf-only.vcf", "lf-0001", "3.0"],
    ["folded-utf8.vcf", "fold-0001", "3.0"],
  ];
  for (const [name, uid, version] of cases) {
    it(`indexes ${name}`, () => {
      expect(indexCard(fixture(name))).toEqual({ uid, version, component: "VCARD" });
    });
  }

  it("fixture photo-1mb.vcf is at least 1,000,000 bytes", () => {
    expect(bytes("photo-1mb.vcf").byteLength).toBeGreaterThanOrEqual(1_000_000);
  });

  it("refuses a card with no UID", () => invalid(fixture("no-uid.vcf")));
  it("refuses two cards in one body", () => invalid(fixture("two-cards.vcf")));
  it("refuses vCard 2.1", () => invalid(fixture("vcard21.vcf")));
  it("refuses a UID of 1025 bytes", () => invalid(wrap("BEGIN:VCARD", "VERSION:3.0", `UID:${"a".repeat(1025)}`, "END:VCARD")));
  it("accepts a UID of 1024 bytes", () => {
    expect(indexCard(wrap("BEGIN:VCARD", "VERSION:3.0", `UID:${"a".repeat(1024)}`, "END:VCARD")).uid).toHaveLength(1024);
  });
  it("counts UID length in bytes", () => invalid(wrap("BEGIN:VCARD", "VERSION:3.0", `UID:${"é".repeat(513)}`, "END:VCARD")));
  it("refuses an empty UID", () => invalid(wrap("BEGIN:VCARD", "VERSION:3.0", "UID:", "END:VCARD")));
  it("refuses a missing END", () => invalid(wrap("BEGIN:VCARD", "VERSION:3.0", "UID:x")));
  it("refuses text outside the card", () => invalid(wrap("junk", "BEGIN:VCARD", "VERSION:3.0", "UID:x", "END:VCARD")));
  it("accepts a card with no FN (D-024)", () => {
    expect(indexCard(wrap("BEGIN:VCARD", "VERSION:4.0", "UID:x", "END:VCARD")).version).toBe("4.0");
  });
  it("accepts lowercase property names", () => {
    expect(indexCard(fixture("lowercase.vcf"))).toEqual({ uid: "lower-0001", version: "3.0", component: "VCARD" });
  });
  it("ignores a UID inside a group prefix", () => {
    expect(indexCard(wrap("BEGIN:VCARD", "VERSION:3.0", "g1.UID:grouped", "END:VCARD")).uid).toBe("grouped");
  });
});

describe("parseCardProperties", () => {
  it("parses a grouped property and drops the photo", () => {
    const props = parseCardProperties(fixture("apple-contact.vcf"));
    expect(props).toContainEqual({
      group: "ITEM1",
      name: "EMAIL",
      params: new Map([["TYPE", ["INTERNET", "pref"]]]),
      value: "jane@example.com",
    });
    expect(props.find((p) => p.name === "PHOTO")).toBeUndefined();
    expect(props.find((p) => p.name === "X-ABLABEL")?.group).toBe("ITEM1");
  });

  it("unescapes text values", () => {
    const [note] = parseCardProperties(wrap("BEGIN:VCARD", "NOTE:a\\, b\\; c\\nd\\\\e", "END:VCARD")).filter((p) => p.name === "NOTE");
    expect(note!.value).toBe("a, b; c\nd\\e");
  });

  it("parses one quoted param containing a comma", () => {
    const [adr] = parseCardProperties(wrap('ADR;LABEL="1 Main St, Town":;;1 Main St;Town;;;')).filter((p) => p.name === "ADR");
    expect(adr!.params.get("LABEL")).toEqual(["1 Main St, Town"]);
    expect(adr!.params.size).toBe(1);
  });

  it("splits a comma-separated param into values and upper-cases the name", () => {
    const [tel] = parseCardProperties(wrap("tel;type=work,voice:+41 1")).filter((p) => p.name === "TEL");
    expect(tel!.params.get("TYPE")).toEqual(["work", "voice"]);
  });

  it("unfolds CRLF and LF folds", () => {
    expect(parseCardProperties("NOTE:abc\r\n def\r\nX:1\n\tsecond\nY:2\n").map((p) => p.value)).toEqual(["abcdef", "1second", "2"]);
  });

  it("recovers folded UTF-8 text", () => {
    const note = parseCardProperties(fixture("folded-utf8.vcf")).find((p) => p.name === "NOTE")!;
    expect(note.value.startsWith("Zürich, 東京, Привет, 안녕하세요, 😀 ")).toBe(true);
    expect(note.value.endsWith("end")).toBe(true);
  });

  it("skips PHOTO, LOGO, SOUND and KEY by default and honours a custom skip", () => {
    const text = wrap("PHOTO:aaaa", "LOGO:bbbb", "SOUND:cccc", "KEY:dddd", "FN:x");
    expect(parseCardProperties(text).map((p) => p.name)).toEqual(["FN"]);
    expect(parseCardProperties(text, (n) => n === "FN").map((p) => p.name)).toEqual(["PHOTO", "LOGO", "SOUND", "KEY"]);
  });

  it("keeps base64 values as-is when not skipped", () => {
    const [p] = parseCardProperties(wrap("PHOTO;ENCODING=b:ab\\ncd=="), () => false);
    expect(p!.value).toBe("ab\\ncd==");
  });

  it("parses the large photo card without retaining the photo", () => {
    const props = parseCardProperties(fixture("photo-1mb.vcf"));
    expect(props.map((p) => p.name)).toEqual(["BEGIN", "VERSION", "PRODID", "N", "FN", "UID", "END"]);
  });
});
