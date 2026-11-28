import { expect, it } from "vitest";
import { d, el, serialize } from "@krugerm/dav";

it("uses caller prefixes and declares them on the root", () => {
  const known = { "DAV:": "d", "http://owncloud.org/ns": "oc", "http://nextcloud.org/ns": "nc" };
  const out = serialize(
    d("multistatus", [el("http://owncloud.org/ns", "id", "00000042ocabc"), el("http://nextcloud.org/ns", "has-preview", "false")]),
    known,
  );
  expect(out).toContain('<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">');
  expect(out).toContain("<oc:id>00000042ocabc</oc:id>");
  expect(out).not.toMatch(/x\d+:/);
});

it("falls back to x0 only for unregistered namespaces", () => {
  expect(serialize(el("urn:other", "a"))).toContain("<x0:a");
});
