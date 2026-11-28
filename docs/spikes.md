# Spikes

Run on 2026-10-17 before building, per "Spikes before building" in the design doc.

## 1. CPU cost of parsing and recurrence

Scripts: `spikes/cpu.mjs`, `spikes/cpu-opt.mjs`, `spikes/cpu-iter.mjs`. Run with `node spikes/<name>.mjs`.

Method: ical.js 2.2.1 under Node 26 (V8, the engine workerd uses). Worker CPU time excludes I/O waits, so `process.cpuUsage()` around pure computation approximates it. Each figure is the mean over repeated runs after a warm-up, except the cold-JIT row. Recurring events use a `TZID` with a VTIMEZONE and start on 2024-01-01; the query window is October 2026, so a daily series iterates about 1,000 times before reaching it.

| Case | CPU per request |
|---|---|
| PUT, simple event, cold JIT (first request in a fresh isolate) | 10.8 ms |
| PUT, simple event | 1.2 ms |
| PUT, recurring event with 5 overrides | 0.9 ms |
| PUT, 1 MB object with inline `ATTACH` | 1.1 ms |
| calendar-query, 1 month, 100 open-ended recurring series | 970 ms (645 ms optimised) |
| calendar-query, 1 month, 300 open-ended recurring series | 2,900 ms (1,660 ms optimised) |
| calendar-query, 1 month, 500 open-ended recurring series | 4,760 ms (2,700 ms optimised) |
| one DAILY series since 2024, optimised | 11.8 ms |

"Optimised" skips `getOccurrenceDetails()` for instances that end before the window. `spikes/cpu-iter.mjs` shows the remaining cost is ical.js's `RecurIterator` itself: about 7 µs per step in UTC and 10 µs with a `TZID`. It has no fast-forward, so cost grows with the number of instances between DTSTART and the window.

### Findings

- **PUT fits the free plan** once the isolate is warm (about 1 ms). The first request in a cold isolate costs about 11 ms, which is at the free plan's 10 ms limit; Cloudflare applies that limit with some tolerance per request, so occasional cold PUTs should still succeed. This is unverified on a deployed Worker.
- **Typical sync needs no expansion.** Apple clients, DAVx⁵ and Thunderbird sync with `sync-collection` (or ctag plus `PROPFIND` of ETags) followed by `calendar-multiget`. None of these parse or expand anything, so the common path fits the free plan.
- **Time-range queries over recurring data need the paid plan.** A personal calendar with 20 to 50 open-ended series costs roughly 150 to 350 ms per one-month query; 500 series cost about 2.7 s. All are far inside the paid 30 s limit.

### Plan changes

- Implement the "skip details before the window" optimisation and the SQL pre-filter on `recur_until_utc`, so finite series that ended before the window are never parsed.
- Cap iteration per object (100,000 steps) so a pathological RRULE cannot exhaust the CPU budget; an object that hits the cap is included in results (a false positive is safe, a false negative loses data from the client's view).
- README states: free plan works for normal sync; time-range queries over many recurring items need the paid plan. This answers open question 1 in the design doc.
- An instance table materialised at PUT time was considered and rejected; see `docs/decisions.md` (D-002).

## 2. Apple Reminders behaviour

A live recording needs an Apple device with a CalDAV account configured against a stub server, which an unattended run cannot do. This spike instead compiles Reminders and Calendar behaviour from the source and issue trackers of servers that support them (Radicale, sabre/dav, rustical, Baïkal, DAViCal). The owner should confirm it with the manual checklist in `docs/compatibility.md`; see D-003.

### Requests Apple clients make, in order

1. `PROPFIND /.well-known/caldav` (Depth 0). Expects a redirect (301/302/307/308) to the DAV root, or a multistatus with `current-user-principal`.
2. `PROPFIND` on the root or principal for `current-user-principal`, `principal-URL`, `calendar-home-set`, `calendar-user-address-set`, `displayname`, `resourcetype`, `supported-report-set`, and Apple and calendarserver.org extensions (`email-address-set`, `dropbox-home-URL`, `notification-URL`, `schedule-inbox-URL`, `schedule-outbox-URL`, `calendar-proxy-read-for`, `calendar-proxy-write-for`).
3. `OPTIONS` on the calendar home. Reads the `DAV:` header for `calendar-access`; scheduling features are enabled only if `calendar-auto-schedule` is present.
4. `PROPFIND` Depth 1 on the calendar home, asking for about 30 properties per collection: `resourcetype`, `displayname`, `getctag`, `sync-token`, `supported-calendar-component-set`, `calendar-color`, `calendar-order`, `calendar-description`, `calendar-timezone`, `current-user-privilege-set`, `owner`, `supported-report-set`, `quota-available-bytes`, `quota-used-bytes`, `schedule-calendar-transp`, `pushkey`, `push-transports`, `source`, `refreshrate`, `invite`, `allowed-sharing-modes` and others.
5. For each changed collection: `REPORT sync-collection` (sync-level 1) when `supported-report-set` lists it, otherwise `PROPFIND` Depth 1 for `getetag`.
6. `REPORT calendar-multiget` for changed hrefs, asking for `getetag` and `calendar-data`.
7. Writes: `PUT` with `If-None-Match: *` for new objects and `If-Match` for updates; `DELETE` with `If-Match`. Reminders creates lists with `MKCALENDAR` restricted to `VTODO`, and edits list colour and name with `PROPPATCH`.

### Requirements this places on the server

- Every requested property the server doesn't support goes in a `404` propstat; the request still succeeds with 207. One unknown property must never fail a `PROPFIND`.
- `current-user-privilege-set` must include `write` (or `all`) or Apple marks the collection read-only.
- Reminders lists only collections whose `supported-calendar-component-set` contains `VTODO`; Calendar lists those containing `VEVENT`. A collection with both shows in both apps.
- `PUT` responses carry an `ETag` header only when the stored body equals the sent body byte-for-byte (RFC 4791 §5.3.4). This server never rewrites bodies, so it always returns one, and Apple skips the follow-up `GET`.
- `href` values must be consistent: collections end with `/`, the same percent-encoding on every response, and paths absolute.
- `PROPPATCH` of properties the server does not model (Apple sends several calendarserver.org and apple.com properties) should succeed and store them as dead properties; refusing them makes Apple retry on every sync.
- Reminders stores subtasks as `RELATED-TO` and ordering as `X-APPLE-SORT-ORDER`. Both survive because bodies are stored as sent.
- Apple sends `Depth: 1` `PROPFIND` requests with `Brief: t` or `Prefer: return=minimal`; honouring them is optional.

### Plan changes

- Store dead properties per collection (D-004).
- Return `404` propstats for every unknown property, in every `PROPFIND` and `REPORT`.
- Fixtures in `tests/fixtures/` include Apple-style VTODOs (with `X-APPLE-SORT-ORDER`, `RELATED-TO`, `VALARM` with `X-WR-ALARMUID`) and DAVx⁵/Tasks.org-style VTODOs (DUE-only, no dates).

## 3. Event stream gap recovery

An automated test covers this: `test/events.test.ts` ("recovers from a crash between the D1 commit and queue.send() through the cron") makes `queue.send()` throw after the D1 batch commits, checks that the change row stays unpublished, runs the scheduled handler, and checks that the cron sends the event and marks the row published.

Result: pass. The client's PUT returns 201 and the object is durable; the change row stays `published = 0`; a cron run inside the 30-second grace period sends nothing (so it can't race a request whose own send is still in flight); the next run sends exactly one message and marks the row; later runs don't re-send it. A second test fails the queue for 120 writes and confirms the cron drains them in pages of 100, oldest revision first.

## 4. CardDAV spike 1: CPU and memory

Script: `spikes/carddav-cpu.mjs` (run steps are in its header comment: Node's type stripping rejects `src/vcard/card.ts`, so the script is bundled with esbuild first). Run on 2026-11-27 under Node 26.9 (V8, as workerd). Method as in section 1: `process.cpuUsage()` around pure computation, warm-up, mean over repeats, one cold row. Memory is `heapUsed + external` held after the build, relative to a settled baseline, the maximum of 5 runs (so it includes garbage not yet collected and over-reads slightly). The book is 2,000 cards, 41.7 MB of text: typical cards of about 530 bytes with grouped `item1.EMAIL`, 5% with a 100 KB photo and 5% with a 300 KB photo. Photo bytes are skipped by `parseCardProperties` but still unfolded.

Not measured: D1 and R2 reads (I/O, which costs no CPU) and workerd's own cost to decode a D1 row or stream an R2 body. Responses are built as one string and UTF-8 encoded (what `new Response(string)` does); streaming does not exist yet (Task 8), so "one string" rows are the unstreamed cost and "per 50-card chunk" rows are the streamed upper bound.

| Case | CPU | Peak heap |
|---|---|---|
| `indexCard`, typical card, cold (first call) | 0.24 ms | |
| `indexCard`, typical card, warm | 0.01 ms | |
| `indexCard`, `photo-1mb.vcf` (1.01 MB) | 0.75 ms | |
| `indexCard`, generated 1 MB photo card | 0.61 ms | |
| addressbook-query `contains` on FN and EMAIL, 2,000 cards, first run | 77 ms | |
| same, warm, photos skipped (default) | 33 ms | |
| same, photos not skipped | 32 ms | |
| same, one 50-card chunk | 0.95 ms | |
| multiget 10 typical cards | 0.02 ms | 0.1 MB |
| multiget 50 typical cards | 0.09 ms | 0.3 MB |
| multiget 10 cards, 100 KB photos | 0.85 ms | 6.6 MB |
| multiget 50 cards, 100 KB photos | 4.6 ms | 31 MB |
| multiget 10 cards, 300 KB photos | 2.6 ms | 19 MB |
| multiget 50 cards, 300 KB photos | 17.7 ms | 64 MB |
| multiget 10 cards, 1 MB photos | 12.3 ms | 44 MB |
| multiget 50 cards, 1 MB photos | 55 ms | 220 MB |
| multiget 10 typical cards, ETag only | under 0.01 ms | |
| sync-collection ETag only, 2,000 cards | 0.30 ms | |
| initial sync, 2,000 cards with `address-data`, one string | 50 ms | 178 MB |
| initial sync, per 50-card chunk (5 x 300 KB, 5 x 100 KB photos) | 1.9 ms | 12.7 MB |
| initial sync, average per 50-card chunk (2,000 / 40) | 1.2 ms | |

Incremental sync returns a subset of the initial answer, so its cost is bounded by the initial rows.

### Pass bars (from the design, Spike 1)

| Bar | Judged on | Result |
|---|---|---|
| PUT of a typical card fits the free plan (10 ms CPU) | warm 0.01 ms, cold 0.24 ms | Pass |
| 1 MB-photo PUT fits the free plan | 0.6 to 0.75 ms | Pass. No ical.js needed; the line-level scanner already took the fallback (D-024) |
| addressbook-query `contains` on FN and EMAIL over 2,000 cards under 2 s CPU | 33 ms warm, 77 ms first run | Pass, 25 times under the bar. D-025: `card_search` not built |
| multiget of 10 typical cards fits the free plan | 0.02 ms | Pass |
| sync-collection, ETag only, fits the free plan | 0.30 ms for 2,000 cards | Pass |
| every case under 2 s CPU on the paid plan, including initial sync with `address-data` over 2,000 cards | worst: 55 ms (multiget of 50 x 1 MB), 50 ms (initial sync) | Pass |
| every case under 64 MB peak memory with streaming | per-chunk rows | Pass only if chunks are capped by bytes (below). Unstreamed, the whole book costs 178 MB and fails |

Free plan, outside the bars: multiget of 10 cards with 1 MB photos costs 12 ms CPU, above the 10 ms limit. 300 KB photos (2.6 ms) fit. The README's "Free plan" section says photo-heavy multiget can need the paid plan.

### Findings

- CPU is not the constraint anywhere. The query spends its time in `unfold` (a regex replace and split over the whole body, photo included), which is why skipping photo properties changes nothing (33 ms against 32 ms). 2,000 cards cost 33 ms; the calendar precedent was 1.7 s.
- Memory is the constraint. Heap is about 4.4 times the raw card bytes for 15 MB or more and 6.2 to 6.4 times for chunks of 1 to 3 MB, in one multistatus (card text, escaped copy, joined string, encoded bytes). A 50-card chunk of 300 KB photos costs 64 MB and of 1 MB photos 220 MB. A fixed count of 50 cards per chunk therefore breaks the 64 MB bar for photo books.
- Thunderbird's multiget batch is 500 hrefs by default (`carddav.multiget.batchSize`), so one request can name 500 photo cards. The response writer bounds each chunk by bytes.

### Plan changes

- Task 8 streams multiget, addressbook-query and sync-collection responses in chunks of at most 50 cards and at most 4 MB of raw card text per chunk, whichever is reached first (estimated peak about 25 MB for a 4 MB chunk at 6.2 to 6.4 times, under 64 MB; chunks are pulled by the client, see D-025; a single card above 4 MB is its own chunk, so `max-resource-size` should stay well under 4 MB).
- Record the byte cap as D-025 consequence; no `card_search` table, no extra D1 writes on PUT.

## 5. CardDAV spike 2: client behaviour

Desk research as D-003: no Apple device, DAVx5 or Thunderbird session was recorded. Sources are listed in D-026, one per finding. The owner confirms with the CardDAV part of `docs/compatibility.md`.

### Findings

- **Apple Contacts and the me-card.** macOS Contacts and iOS send `PROPPATCH` on the addressbook home (`/addressbooks/<user>/` in sabre's tree) setting `{http://calendarserver.org/ns/}me-card` to a `DAV:href` of the user's own card. sabre/dav stores it as an ordinary dead property, and notes that a server that does not support it can crash Contacts when the user picks a me-card. Storing it needs no new table: D-004's dead-property store covers it, provided it is allowed on the home collection.
- **Apple and several address books.** Contacts shows only one address book per account and loses changes to others on some versions (Radicale and Baikal reports). Nothing server-side fixes it; the README says so, as the design's Client notes planned.
- **vCard 4.0.** macOS Contacts rejects a server that advertises 4.0 in `supported-address-data` and stops syncing; iOS shows corrupted non-ASCII text in 4.0 cards. DAVx5 uploads 4.0 only when `supported-address-data` lists it. Thunderbird reads `supported-address-data` once per session and converts its cards to 3.0 when 4.0 is not listed. The design's decision (advertise 3.0 only) is confirmed by all three.
- **address-data in sync-collection.** Thunderbird asks for `getetag` and `address-data` in both its initial and incremental `sync-collection`, with `sync-level` 1, and then multigets only what the response lacked, 500 hrefs at a time. DAVx5 lists members with `PROPFIND` Depth 1 for `getetag` and `resourcetype`, then multigets (it does not use `address-data` in sync). Apple Contacts uses `sync-collection` for the change list; no source shows it asking for `address-data` there. The server must therefore answer `address-data` in `sync-collection`.
- **Multiget with a version.** DAVx5 adds `<address-data content-type="text/vcard" version="4.0"/>` to its multiget only when `supported-address-data` listed 4.0; against this server it sends none. Per the design, a version attribute naming a version other than the stored one returns the stored card.
- **Unknown properties.** Thunderbird counts a property only if it is in a 200 propstat (a 404 means the property is absent), so the D-003 rule of a 404 propstat per unknown property holds for CardDAV.
