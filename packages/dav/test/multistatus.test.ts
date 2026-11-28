import { expect, it } from "vitest";
import { d, multistatus, propResponse, serialize, statusResponse, streamMultistatus, type XNode } from "@krugerm/dav";

it("propResponse groups lookups into 200 and 404 propstats", async () => {
  const node = await propResponse("/f", ["{DAV:}getetag", "{DAV:}nope"], (k) =>
    k === "{DAV:}getetag" ? { key: k, value: '"abc"' } : { key: k, missing: true },
  );
  const xml = serialize(node);
  expect(xml).toContain("HTTP/1.1 200 OK");
  expect(xml).toContain("HTTP/1.1 404 Not Found");
});

it("propResponse accepts an async lookup and extra results", async () => {
  const node = await propResponse("/f", ["{DAV:}displayname"], async (k) => ({ key: k, value: "F" }), [
    { key: "{urn:x}extra", value: "1" },
  ]);
  const xml = serialize(node);
  expect(xml).toContain("<d:displayname>F</d:displayname>");
  expect(xml).toContain("extra>1<");
});

async function* parts(): AsyncGenerator<XNode> {
  yield statusResponse("/gone", 404);
  for (const n of ["a", "b"]) {
    yield await propResponse(`/${n}`, ["{DAV:}displayname"], (k) => ({ key: k, value: n }));
  }
}

it("streamMultistatus output equals serialize of the same tree", async () => {
  const head = [d("sync-token", "tok")];
  const all: XNode[] = [];
  for await (const p of parts()) all.push(p);
  const expected = serialize(multistatus([...head, ...all]));
  const res = await streamMultistatus(head, parts());
  expect(res.status).toBe(207);
  expect(res.headers.get("Content-Type")).toBe("application/xml; charset=utf-8");
  expect(await res.text()).toBe(expected);
});
