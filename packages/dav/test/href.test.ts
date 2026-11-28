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

it("decodeSegment throws on malformed percent-encoding", () => {
  expect(() => decodeSegment("%E0%A4%A")).toThrow();
});
