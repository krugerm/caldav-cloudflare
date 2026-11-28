import { expect, it } from "vitest";
import { decodeSegment, encodeSegment, pathOf } from "@krugerm/dav";

it("pathOf accepts full URLs and absolute paths", () => {
  expect(pathOf("https://h/remote.php/dav/files/u/a%20b.txt", "https://h/")).toBe("/remote.php/dav/files/u/a b.txt");
  expect(pathOf("/remote.php/dav/files/u/x", "https://h/")).toBe("/remote.php/dav/files/u/x");
  expect(pathOf("https://other/x", "https://h/")).toBeNull();
});

it("encodeSegment round-trips through decodeSegment", () => {
  for (const s of ["a b", "ä", "100%", "a+b"]) expect(decodeSegment(encodeSegment(s))).toBe(s);
});

it("encodeSegment writes uppercase percent-hex by default", () => {
  expect(encodeSegment("ü a")).toBe("%C3%BC%20a");
});

it("encodeSegment with lowercaseHex writes lowercase percent-hex (stock Nextcloud, S-17)", () => {
  expect(encodeSegment("ü a", { lowercaseHex: true })).toBe("%c3%bc%20a");
  expect(encodeSegment("a@b+c", { lowercaseHex: true })).toBe("a@b+c");
  expect(decodeSegment(encodeSegment("100% ü", { lowercaseHex: true }))).toBe("100% ü");
});

it("decodeSegment throws on malformed percent-encoding", () => {
  expect(() => decodeSegment("%E0%A4%A")).toThrow();
});
