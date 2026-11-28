// CardDAV spike 1: CPU and peak heap of PUT validation, addressbook-query and multiget/sync bodies.
// Same method as cpu.mjs: process.cpuUsage() around pure computation, warm-up, means over repeats,
// one cold row. Node's type stripping rejects card.ts (a parameter property), so bundle first:
//   npx esbuild spikes/carddav-cpu.mjs --bundle --platform=node --format=esm --outfile=/tmp/carddav-cpu.mjs
//   PHOTO_FIXTURE=$PWD/tests/fixtures/photo-1mb.vcf node --expose-gc /tmp/carddav-cpu.mjs
// (`node spikes/carddav-cpu.mjs` alone fails on the import; the bundle needs PHOTO_FIXTURE because
// import.meta.url then points at the bundle.)
import { readFileSync } from "node:fs";
import { indexCard, parseCardProperties } from "../src/vcard/card.ts";
import { escapeXml } from "../src/dav/xml.ts";

const gc = globalThis.gc ?? (() => {});
const enc = new TextEncoder();

function typicalCard(i, photoBytes = 0) {
  let photo = "";
  if (photoBytes > 0) {
    const b64 = Buffer.alloc(Math.floor((photoBytes * 3) / 4), (i % 200) + 1).toString("base64");
    const line = `PHOTO;ENCODING=b;TYPE=JPEG:${b64}`;
    photo = line.match(/.{1,74}/g).join("\r\n ") + "\r\n";
  }
  return (
    `BEGIN:VCARD\r\nVERSION:3.0\r\nPRODID:-//Apple Inc.//macOS 14.0//EN\r\nUID:card-${i}@spike\r\n` +
    `N:Surname${i};Given${i};;;\r\nFN:Given${i} Surname${i}\r\nORG:Company ${i % 50};\r\n` +
    `item1.EMAIL;TYPE=INTERNET;TYPE=HOME;TYPE=pref:given${i}@example.org\r\nitem1.X-ABLabel:_$!<Home>!$_\r\n` +
    `EMAIL;TYPE=INTERNET;TYPE=WORK:work${i}@company${i % 50}.example\r\nTEL;TYPE=CELL;TYPE=VOICE;TYPE=pref:+41 79 555 ${String(i).padStart(4, "0")}\r\n` +
    `ADR;TYPE=HOME;TYPE=pref:;;${i} Main Street;Zurich;;8001;Switzerland\r\nNOTE:Met at a conference in 2024.\\nFollow up about the project.\r\n` +
    `BDAY:1985-03-${String(1 + (i % 28)).padStart(2, "0")}\r\nREV:2026-10-01T09:00:00Z\r\n${photo}END:VCARD\r\n`
  );
}

function cpuMs(fn, reps) {
  for (let i = 0; i < 3; i++) fn();
  const t0 = process.cpuUsage();
  for (let i = 0; i < reps; i++) fn();
  const d = process.cpuUsage(t0);
  return (d.user + d.system) / 1000 / reps;
}
function cpuMsOnce(fn) {
  const t0 = process.cpuUsage();
  const r = fn();
  const d = process.cpuUsage(t0);
  return [(d.user + d.system) / 1000, r];
}

// Heap held while the result is live, relative to a settled baseline. A proxy for peak: the build keeps
// the card text, the escaped copy and the joined string alive together until the join returns.
function heapMb(fn) {
  let best = 0;
  let result;
  for (let k = 0; k < 5; k++) {
    result = undefined;
    gc();
    gc();
    const base = process.memoryUsage();
    result = fn();
    const after = process.memoryUsage();
    best = Math.max(best, (after.heapUsed + after.external - base.heapUsed - base.external) / 1048576);
  }
  return [best, result];
}

// What a multistatus carries per card, mirroring the calendar-multiget response shape.
function responseFor(i, body) {
  return (
    `<response><href>/dav/u/contacts/card-${i}.vcf</href><propstat><prop><getetag>"${"a".repeat(32)}"</getetag>` +
    `<card:address-data>${escapeXml(body)}</card:address-data></prop><status>HTTP/1.1 200 OK</status></propstat></response>\n`
  );
}
function multistatus(bodies, withData = true) {
  const parts = bodies.map((b, i) =>
    withData
      ? responseFor(i, b)
      : `<response><href>/dav/u/contacts/card-${i}.vcf</href><propstat><prop><getetag>"${"a".repeat(32)}"</getetag></prop><status>HTTP/1.1 200 OK</status></propstat></response>\n`,
  );
  return enc.encode(`<?xml version="1.0" encoding="utf-8"?>\n<multistatus xmlns="DAV:">${parts.join("")}</multistatus>`);
}

const rows = [];
const row = (c, cpu, mb) => rows.push({ case: c, cpu_ms: cpu === null ? "" : cpu.toFixed(2), heap_mb: mb === null ? "" : mb.toFixed(1) });

// (a) PUT validation
const typical = typicalCard(1);
const big = readFileSync(process.env.PHOTO_FIXTURE ?? new URL("../tests/fixtures/photo-1mb.vcf", import.meta.url), "utf8");
const [cold] = cpuMsOnce(() => indexCard(typicalCard(999)));
row("indexCard typical card, cold (first call)", cold, null);
row(`indexCard typical card (${typical.length} B)`, cpuMs(() => indexCard(typical), 2000), null);
row(`indexCard photo-1mb.vcf (${(big.length / 1048576).toFixed(2)} MB)`, cpuMs(() => indexCard(big), 20), null);
const p1 = typicalCard(2, 1024 * 1024);
row("indexCard generated 1 MB photo card", cpuMs(() => indexCard(p1), 20), null);

// (b) addressbook-query contains on FN and EMAIL over 2,000 cards (5% 100 KB, 5% 300 KB photos)
const cards = Array.from({ length: 2000 }, (_, i) => typicalCard(i, i % 20 === 0 ? 100 * 1024 : i % 20 === 1 ? 300 * 1024 : 0));
const totalMb = cards.reduce((n, c) => n + c.length, 0) / 1048576;
console.log(`2,000 cards, ${totalMb.toFixed(1)} MB of text`);
function contains(needle) {
  let hits = 0;
  for (const text of cards) {
    const props = parseCardProperties(text);
    if (props.some((p) => (p.name === "FN" || p.name === "EMAIL") && p.value.toLowerCase().includes(needle))) hits++;
  }
  return hits;
}
const [queryCold] = cpuMsOnce(() => contains("given17"));
row("addressbook-query contains FN/EMAIL, 2,000 cards, first run", queryCold, null);
row("addressbook-query contains FN/EMAIL, 2,000 cards (skip photos, default)", cpuMs(() => contains("given17"), 3), null);
function containsNoSkip(needle) {
  let hits = 0;
  for (const text of cards) {
    const props = parseCardProperties(text, () => false);
    if (props.some((p) => (p.name === "FN" || p.name === "EMAIL") && p.value.toLowerCase().includes(needle))) hits++;
  }
  return hits;
}
row("addressbook-query, same, photos not skipped (upper bound)", cpuMs(() => containsNoSkip("given17"), 3), null);
// Streamed upper bound: one 50-card chunk, worst case (10 photo cards of 300 KB in it).
const chunk = cards.slice(0, 50);
row("addressbook-query, one 50-card chunk", cpuMs(() => { for (const t of chunk) parseCardProperties(t); }, 20), null);

// (c) multiget of 10 and 50 cards at 100 KB, 300 KB, 1 MB, plus typical
for (const [label, bytes] of [["typical", 0], ["100 KB photo", 100 * 1024], ["300 KB photo", 300 * 1024], ["1 MB photo", 1024 * 1024]]) {
  for (const n of [10, 50]) {
    const bodies = Array.from({ length: n }, (_, i) => typicalCard(i, bytes));
    const cpu = cpuMs(() => multistatus(bodies), n * (bytes || 1) > 5e6 ? 3 : 20);
    const [mb] = heapMb(() => multistatus(bodies));
    row(`multiget ${n} cards, ${label}, one string`, cpu, mb);
  }
}
const ten = Array.from({ length: 10 }, (_, i) => typicalCard(i));
row("multiget 10 typical cards, ETag-only", cpuMs(() => multistatus(ten, false), 200), null);
const manyEtag = Array.from({ length: 2000 }, () => "");
row("sync-collection ETag-only, 2,000 cards", cpuMs(() => multistatus(manyEtag, false), 20), null);

// (d) initial sync of all 2,000 with address-data
row("initial sync, 2,000 cards with address-data, one string", cpuMs(() => multistatus(cards), 3), heapMb(() => multistatus(cards))[0]);
// Streamed upper bound: 50-card chunk with the most photo bytes (cards 0..49 hold 3 x 100 KB and 3 x 300 KB).
const heavy = Array.from({ length: 50 }, (_, i) => typicalCard(i, i < 5 ? 300 * 1024 : i < 10 ? 100 * 1024 : 0));
row("initial sync, per 50-card chunk (5 x 300 KB, 5 x 100 KB photos)", cpuMs(() => multistatus(heavy), 20), heapMb(() => multistatus(heavy))[0]);
row("initial sync, per 50-card chunk, average (2,000 / 40)", cpuMs(() => multistatus(cards), 3) / 40, null);

console.table(rows);
