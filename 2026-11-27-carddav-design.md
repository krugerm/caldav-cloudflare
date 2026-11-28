# CardDAV on Cloudflare: design

Status: approved, 2026-11-27, after three review rounds. Author: Mike Kruger.

## Intent

Add contacts (CardDAV, RFC 6352) to the existing CalDAV server in this repository. The same Worker, D1 database, R2 bucket and Queue serve calendars, tasks and contacts. A user has one account and one app password per device for all three, and DAVx⁵ discovers calendars and address books from a single login.

The project serves three uses, all in scope for v1:

1. **The owner's own contacts across devices**, replacing iCloud or Google Contacts. Daily use on real clients is the bar.
2. **A source for other applications**, such as a CRM that keeps its contact list in sync. The event stream and scoped app passwords carry this.
3. **An open source release.** Anyone deploys it with the existing Deploy to Cloudflare button and gets contacts with no extra steps.

The CalDAV design (`2026-10-17-caldav-cloudflare-design.md`) and the decisions log (`docs/decisions.md`) stay in force. This document covers what changes or is added.

## Goals

1. Real clients work for daily use: Apple Contacts (macOS, iOS), DAVx⁵ with the Android contacts app, Thunderbird.
2. Multiple address books per user; each new user, and each existing user on upgrade, gets a default address book.
3. Efficient sync with the same mechanisms calendars use: strong ETags, `getctag`, RFC 6578 `sync-collection`.
4. `addressbook-multiget` and `addressbook-query` (RFC 6352 §8.6 and §8.7), including text matching with the collations the RFC requires.
5. Contact groups work in each client's own style (see Groups).
6. A change event for every contact write, on the existing Queue, with the existing semantics.
7. Deploying or upgrading an existing deployment needs no step beyond `npm run deploy`, and calendar sync keeps working at every moment of the upgrade (see Upgrade order).

## Non-goals (v1)

- Converting between vCard 3.0 and 4.0. Cards are returned in the version they were stored in.
- Partial `address-data` (`prop` selectors). The whole card is returned, as D-015 does for `calendar-data`.
- Sharing address books between users, and the `ACL` method.
- Directory gateway and principal search (`principal-property-search`), which Apple Contacts uses for a company directory.
- Merging duplicate contacts, resizing photos, or any server-side edit of a card.
- A web contacts UI. The admin page gains address-book management only.

## Anti-goals

The CalDAV anti-goals apply to contacts unchanged:

- Losing or silently rewriting client data. A vCard is stored as sent and returned byte-for-byte on GET and in every REPORT.
- A client that "mostly works" with duplicate contacts, lost edits, groups that lose members, or endless re-syncs.
- An event that is lost or reports a change the database doesn't hold.
- A contacts change that breaks calendar sync, events or tokens for existing deployments.

## Constraints

- Everything the CalDAV design says about atomic batches, the `write_guard`, R2 spill, ETags from content (D-012), UTF-8 text bodies (D-011), CR as `&#13;` in XML (D-016), control characters (D-020) and the event stream holds for cards.
- Existing deployments hold real data. The migration is additive and must not change any calendar row or sync token. Calendar events keep every field and value and gain `kind`.
- Workers runtime: `MKCOL`, `REPORT` and `PROPFIND` reach the Worker (D-010). CardDAV defines no new HTTP method.
- Free plan: ETag-only sync-collection and multiget of 10 typical cards must fit its CPU limit, as calendar sync does. Sync of photo-heavy books may need the paid plan; Spike 1 measures it and the README states the result.
- Memory: no response may hold every body of an address book at once. sync-collection and multiget responses that carry `address-data` are streamed, with bodies read 50 at a time, so the 128 MB isolate limit holds whatever the photo sizes.

## Approaches

Three ways of adding CardDAV were considered. The owner picked the first.

1. **Extend the existing tables and modules (chosen).** Address books are rows in `collections` and cards are rows in `objects` with `component = 'VCARD'`. Sync, ctag, ETags, conditional writes, R2 spill, the change log and both crons are reused as they are; the calendar-specific sites listed under "Code that branches on kind" gain a branch. New code covers vCard validation and query matching, the CardDAV reports, a new URL area and new properties. The calendar-only index columns stay NULL on card rows.
2. **Separate tables** (`addressbooks`, `cards`, their own change log). A cleaner schema, at the cost of a second copy of the sync, change-log, event and cron code that every later fix has to touch twice.
3. **A second Worker in the same repository**, sharing D1 and auth through a service binding. Each protocol deploys alone, at the cost of two deploys, two sets of bindings and a harder Deploy button. None of the three uses needs that independence.

Before picking, the owner also chose between a standalone CardDAV repository, adding CardDAV to this one, and a shared package used by two repositories. They chose this repository.

## Protocol scope

| Area | Spec | v1 |
|---|---|---|
| Discovery | RFC 6764 `/.well-known/carddav`; RFC 6352 §7.1.1 `addressbook-home-set` on the principal | yes |
| WebDAV core | Same methods as calendars, on address books and cards | yes |
| | `MOVE` of cards | between one user's address books only; never between an address book and a calendar |
| Collection creation | Extended MKCOL (RFC 5689) with `resourcetype` `addressbook`; admin page and API | yes |
| CardDAV properties | `addressbook-description` (writable, §6.2.1), `supported-address-data` (vCard 3.0 only: see Calls made), `supported-collation-set` (§8.3.1), `max-resource-size` (CardDAV namespace), `resourcetype` `addressbook`, `supported-report-set` listing `addressbook-multiget`, `addressbook-query` and `sync-collection`; `displayname` | yes |
| Reports | `addressbook-multiget` (§8.7), `addressbook-query` (§8.6) with `prop-filter`, `param-filter`, `text-match` (with `negate-condition`, §10.5.4), `is-not-defined`, `test="anyof|allof"`, `limit`/`nresults` | yes |
| Query semantics | `test` defaults to `anyof` on both `filter` and `prop-filter` (§10.5, §10.5.1), unlike CalDAV filters, which AND their children. A result cut by `limit` returns 207 with a `507` `DAV:response` for the Request-URI, which doesn't count toward the limit (§8.6.2). An unknown collation gets `supported-collation` and an unsupported filter element gets `supported-filter` (§8.3, §8.6) | yes |
| Collations | `i;unicode-casemap` (default), `i;ascii-casemap`, `i;octet`; match types `equals`, `contains`, `starts-with`, `ends-with` | yes |
| Property groups | `prop-filter` names match case-insensitively with any group prefix stripped, so `EMAIL` matches Apple's `item1.EMAIL` (RFC 6350 §3.3, RFC 2426 §4). `card_search`, if built, indexes grouped properties under the base name | yes |
| Sync | RFC 6578 `sync-collection`, `getctag` | yes, shared code |
| Capabilities | `DAV:` header adds `addressbook` | yes |
| Content conversion | `address-data` with a `version` other than the stored card's | no: see Calls made |

URL layout:

| Resource | URL |
|---|---|
| Address-book home | `/dav/addressbooks/<user>/` |
| Address book | `/dav/addressbooks/<user>/<book>/` |
| Card | `/dav/addressbooks/<user>/<book>/<name>.vcf` |

A collection is reachable only under the area that matches its kind: a calendar under `/dav/addressbooks/` is `404`, and the reverse. Each home lists only collections of its own kind.

### Code that branches on kind

The sync-token and change-log logic, ctag, ETags, the write guard, R2 spill and the crons are shared. Everything that names a URL area, a media type, a namespace or a property set is calendar-only today and must branch on the collection's kind. By file:

| File | For address books |
|---|---|
| `src/dav/paths.ts` | parse the `addressbooks` area; `Address` carries the area; `href.home`, `href.collection` and `href.object` build hrefs for the collection's kind (every PROPFIND, multiget, sync-collection and `no-uid-conflict` href comes from these) |
| `src/dav/resolve.ts`, `src/dav/context.ts` | resolving a collection checks its kind matches the area (else `404`); `Resource` carries the kind |
| `src/index.ts` | `/.well-known/carddav` redirect, with and without trailing slash |
| `src/store/collections.ts` | home listing filtered by kind; collection creation takes a kind |
| `src/dav/object.ts` | `text/vcard; charset=utf-8` on GET; PUT media-type check; vCard validation; preconditions (`supported-address-data`, `valid-address-data`, `max-resource-size`, `no-uid-conflict`) in the CARDDAV namespace |
| `src/dav/move.ts` | refuse moves across kinds; CARDDAV preconditions |
| `src/dav/collection.ts` | extended MKCOL accepts `addressbook` (both resourcetype checks), sets `addressbook-description`, defaults components to `VCARD`; a resourcetype that doesn't match the URL area is `403 valid-resourcetype`; CARDDAV precondition list |
| `src/dav/props.ts` | `resourcetype`, `getcontenttype`, `supported-report-set`, `max-resource-size` namespace, `WRITABLE` gains `addressbook-description`; CalDAV-only properties (`supported-calendar-component-set`, `supported-calendar-data`, `calendar-description`, `calendar-timezone`, `calendar-color`) and the `read-free-busy` privilege are absent on address books; `supported-address-data` and `supported-collation-set` are absent on calendars; principal gains `addressbook-home-set` |
| `src/dav/report.ts` | dispatch for `addressbook-multiget` and `addressbook-query`; `address-data` recognised as the body element (requested keys and body loading in multiget and sync-collection); data-type checks |
| `src/events/publish.ts`, `src/store/users.ts`, `src/auth/auth.ts` | see Upgrade order (schema check) |

Error elements always use the namespace of the collection's kind. The builder greps for further `calendars/`, `text/calendar`, `CALDAV` namespace and `VEVENT` uses and records any extra site in `docs/decisions.md`.

## Data model

Migration `0002_carddav.sql` adds columns only and inserts no rows:

- `collections.kind TEXT NOT NULL DEFAULT 'calendar'`, with values `calendar` and `addressbook`. Address books have `components = 'VCARD'`.
- `users.addressbook_provisioned INTEGER NOT NULL DEFAULT 0`. Users created by the new code start at 1.
- Collection slugs stay unique per user across both kinds (the existing `collections_live_slug` index). Event consumers deduplicate on `(collection slug, object)`, so a calendar and an address book sharing a slug would collide in their streams.
- Existing users get their default address book lazily, as D-019 creates the bootstrap user: on the first authenticated DAV request, or admin view of the user or their collection list (never on user deletion), for a user whose `addressbook_provisioned` is 0, one batch creates a `contacts` address book, logs its `collection.created` change row and sets the flag. The batch begins with a guard that the flag is still 0, so of two concurrent first requests (DAVx⁵ sends several in parallel) only one creates the book. The other treats a guard failure or a unique-slug violation as "already provisioned", re-reads and carries on. If the user already has a live collection called `contacts`, the address book is called `addressbook`. If both slugs are taken, the flag is set and no book is created; the user creates one in the admin page. A user who later deletes the book doesn't get it back. Any other provisioning error is logged and the request is served without it; the next request retries, so a provisioning fault can never fail a calendar request. A test runs two first requests concurrently and checks one book, one change row and one event.
- Card rows in `objects`: `component = 'VCARD'`, `uid` from the vCard `UID`, `dtstart_utc`, `dtend_utc` and `is_recurring` NULL or 0.
- Whether `addressbook-query` needs a search index table is decided by spike 1 (see Query cost).

New users get `calendar`, `tasks` and `contacts` (extends D-008).

### Upgrade order

The `deploy` script changes to apply migrations before deploying the Worker (`wrangler d1 migrations apply caldav --remote && wrangler deploy`). Old code never names the new columns, so it runs correctly against the migrated schema, and the migration adds no collection rows the old code could serve as calendars. New code goes live only after the columns exist.

- **First deploy:** the database doesn't exist yet, so the migrate step fails. The script (`scripts/deploy.sh`) recognises wrangler's "database not found" error only, and then runs deploy and migrate in the old order, which `wrangler deploy`'s resource creation needs. With no existing calendars, the window between the two can't break anything. Any other migrate failure stops the script before deploying. A fresh Deploy-button deploy is part of the release checklist.
- **Deploy paths that skip the script (schema-off mode):** new code checks for both new columns (`pragma_table_info` on `collections` and `users`). It caches only a positive answer per isolate; while the answer is negative it checks again on every request, so an isolate switches to schema-on on its first request after the migration lands. Until then, the Worker behaves as the current release does:
  - auth doesn't read `addressbook_provisioned`, and no address book is provisioned;
  - `createUser` doesn't write the flag and creates no address book;
  - events are built without reading `collections.kind` and omit `kind`;
  - the address-book area answers `503`, and the admin listing ignores kind;
  - `/admin` shows a banner: "Database migration 0002 hasn't been applied. Run `npx wrangler d1 migrations apply caldav --remote`." This banner is new work.

  A plain `wrangler deploy` therefore never takes calendars, events or the cron down.
- **Workers Builds:** the builder checks which command a Deploy-button fork runs and makes it `npm run deploy`.
- **Rollback:** rolling the Worker back past this release is unsupported once any address book exists, because the old code lists address books in the calendar home. The README upgrade notes say so and give the recovery: deploy this release again.

## Validation on PUT

- `Content-Type` is `text/vcard` (and `text/x-vcard`, which older clients send). Anything else is `403 supported-address-data`.
- The body is valid UTF-8 (D-011) and parses as exactly one vCard, version 3.0 or 4.0. vCard 2.1 and multi-card bodies are `403 valid-address-data`.
- The card has a `UID` (RFC 6352 §6.3.2.1 makes it required) of at most 1 KB, unique within the address book (`403 no-uid-conflict` with the conflicting href, as D-023 does for calendars). A PUT that replaces a card with one of a different UID is refused the same way.
- No C0 control characters other than tab, CR and LF (D-020).
- Size limit `MAX_OBJECT_BYTES` (10 MiB). Cards with large inline photos go to R2 above `R2_THRESHOLD_BYTES`, as calendar bodies do.
- A calendar collection refuses `text/vcard`, and an address book refuses `text/calendar`, with the matching `supported-*-data` precondition.
- The server never adds or rewrites properties, including a missing `REV` or `PRODID`.

## Groups

Clients represent groups in two incompatible ways, and the server stores both as sent:

- **Apple Contacts** (vCard 3.0): a group is its own card with `X-ADDRESSBOOKSERVER-KIND:group` and one `X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:<UID>` per member.
- **vCard 4.0** (Thunderbird, DAVx⁵ in that mode): `KIND:group` with `MEMBER` properties.
- **DAVx⁵** can also use `CATEGORIES` on each contact, chosen in its account settings.

No conversion happens between styles. The README tells users that groups made in one style show up as plain contacts, or not at all, in a client that uses another, and recommends DAVx⁵'s "groups are separate vCards" setting when the account is shared with Apple devices. The compatibility checklist tests group creation and membership changes from each client.

## Query cost

`addressbook-query` needs card contents. Normal sync never runs it, and Apple Contacts and DAVx⁵ sync with `sync-collection` and multiget, so query cost lands on explicit searches only.

`addressbook-query` is not required to fit the free plan, matching calendar time-range queries (README "Free plan"). The README says large searches need the paid plan.

The default plan parses cards in code, 50 at a time, as calendar-query does for bodies (D-021). Spike 1 measures it. If a `contains` query over 2,000 cards takes more than 2 s of CPU (the calendar precedent is 1.7 s for its worst case), the build adds a `card_search` table filled at PUT with the normalised text of `FN`, `N`, `NICKNAME`, `EMAIL`, `TEL`, `ORG` and `UID`, used as an SQL pre-filter before the exact match in code. The pre-filter may only add candidates, never drop one the exact test would match.

## Event stream

Card writes use the existing messages. `component` is `"VCARD"` and `object` is the card's name (`<name>.vcf`).

One field is added to every message: `"kind": "calendar" | "addressbook"`, the kind of the collection. The schema version stays `"v": 1`.

Contact events go on the same `caldav-changes` Queue and are always on (owner's decision). After an upgrade, existing consumers receive `component: "VCARD"` events and `collection.created` for each new default address book. The README's event-stream section and upgrade notes tell consumers that contact events have `component: "VCARD"` and `kind: "addressbook"`, and that the filter for contacts is `kind === "addressbook"` (collection events carry no `component`, so filtering on `component` misses them). An object event with no `kind` is a calendar event: old isolates, the old cron and schema-off mode publish without `kind`. A `collection.*` event with no `kind`, seen during the upgrade window, may be an address book; the consumer resolves it with a PROPFIND of `/dav/addressbooks/<user>/<slug>/`. Consumers read card contents with GET or `addressbook-multiget`, using an app password scoped to the address books they consume.

## Administration

- The admin page and API list, create and delete address books next to calendars. `POST /admin/api/users/<user>/collections` takes `"kind": "addressbook"`; `components` is ignored for address books.
- App-password scopes already list collection slugs, so a password can be limited to one address book, read-only, for a CRM consumer.
- Existing full-access app passwords reach contacts after the upgrade (owner's decision), matching one password per device for everything. The README upgrade notes tell owners to revoke any full-access password that shouldn't reach contacts.
- Quota reporting counts card bytes with calendar bytes.

## Client notes

- **Apple Contacts** shows one address book per account: the first one it finds in the home, which it remembers. It cannot create address books. The README says so. Apple sets properties such as `me-card` on the home or principal; where those land and whether the server must store them is a spike 2 question.
- **DAVx⁵** lists every address book in the home and can create them with extended MKCOL.
- **Thunderbird** adds an address book by URL, or finds them through `/.well-known/carddav`.

## Testing

- Unit and protocol tests in the Workers Vitest pool, as for calendars: vCard validation, UID rules, the collation and match-type table, `param-filter`, `is-not-defined`, `anyof`/`allof`, `limit`, multiget, sync-collection over cards, MOVE refusals across kinds, events with `kind`.
- Fixtures in `tests/fixtures/` from RFC 6350 and RFC 6352 examples and from each target client (Apple 3.0 card and group card, DAVx⁵, Thunderbird 4.0 card, a card with a 1 MB inline photo, a card with a BOM, an LF-only card), checked byte-for-byte through GET, multiget and sync-collection.
- Migration test: a database at `0001` with users, calendars, objects and change rows is migrated. Every calendar sync token and ETag is unchanged, and every pending event has the same fields and values as before, plus `kind: "calendar"`.
- Schema-off test: new code against a `0001` database authenticates, serves calendar PROPFIND and PUT, publishes the PUT's event without `kind`, creates a user through the admin API, runs both crons, and answers `503` under `/dav/addressbooks/`. Then `0002` is applied and the next request in the same isolate is schema-on.
- Old-code events test: an object change row published by the current release's code after `0002` is applied produces an event without `kind`, and the README rule classifies it correctly.
- Provisioning failure test: with provisioning forced to fail, a calendar PROPFIND still succeeds and the next request retries.
- Free-plan sync: multiget and initial sync-collection of address books with photo cards stay within the free plan's limits (Spike 1 sets the numbers).
- `addressbook-query` tests cover the `anyof` default, `negate-condition`, the `507` truncation response, `supported-collation-set`, and the `supported-collation` and `supported-filter` errors.
- GET, PROPFIND (`getcontenttype`, `resourcetype`, `supported-report-set`) and MKCOL with `addressbook-description` on address books and cards.
- tsdav integration tests for CardDAV (`fetchAddressBooks`, `fetchVCards`, create, update, delete) against `wrangler dev`.
- Apple's CalDAVTester CardDAV scripts, run the same way D-023 ran the CalDAV ones. Results and every deliberate non-fix go in `docs/decisions.md`.
- The manual checklist in `docs/compatibility.md` gains a contacts section per client: create, edit, add a photo, delete, create a group, add and remove members, edit offline then sync, two devices editing one contact.

## Spikes before building

1. **vCard parsing and query CPU.** Confirm ical.js parses vCard 3.0 and 4.0 cards from each target client, including Apple group cards, folded lines and base64 photos, without altering what the server stores. Measure CPU for a PUT of a typical card and of a 1 MB photo card, and for `addressbook-query` with a `contains` text match on `FN` and `EMAIL` over 2,000 cards, of which 5% carry 100 KB photos stored inline and 5% carry 300 KB photos stored in R2 (above the 256 KiB threshold). Pass: a PUT of a typical card fits the free plan, and the query takes under 2 s of CPU. Above 2 s, the `card_search` table gets built. Cards use the same R2 threshold as calendar bodies.

   Also measure CPU and peak memory for `addressbook-multiget` of 10 and 50 cards with 100 KB, 300 KB (R2) and 1 MB photos, and for an initial sync-collection with `address-data` of the 2,000-card book. Every body passes through the XML text escaper (D-016) and the multistatus is one string, so photo cards cost far more than calendar bodies.
   - **Pass for sync:** multiget of 10 typical cards and an ETag-only sync-collection fit the free plan. Every case, including initial and incremental sync-collection with `address-data` over the whole 2,000-card book, stays under 64 MB peak memory with streaming, and under 2 s CPU on the paid plan.
   - **Pass for a 1 MB-photo PUT:** fits the free plan. If ical.js parsing it doesn't, PUT validation switches to a line-level vCard scanner (BEGIN/END, VERSION, UID, line folding, control characters) that never decodes property values, and ical.js parses only when a query needs it.
   - If multiget or sync of photo cards can't fit the free plan, the README says so under "Free plan", as for time-range queries.
   - Spike 2 records which clients ask for `address-data` in sync-collection.
   - Grouped properties (`item1.EMAIL`) are part of the query fixture.
2. **Client behaviour.** Compile the requests and properties Apple Contacts, DAVx⁵ and Thunderbird need, from Radicale, sabre/dav, Baïkal and rustical source and issue history (as D-003 did), with particular attention to Apple's `me-card`, the properties Apple reads on the home and principal, and how each client handles a `404` property propstat. The owner verifies with the manual checklist.

## References

| Spec | Covers |
|---|---|
| [RFC 6352](https://www.rfc-editor.org/rfc/rfc6352) | CardDAV: address books, reports, preconditions |
| [RFC 6350](https://www.rfc-editor.org/rfc/rfc6350) | vCard 4.0 |
| [RFC 2426](https://www.rfc-editor.org/rfc/rfc2426) | vCard 3.0 |
| [RFC 4790](https://www.rfc-editor.org/rfc/rfc4790) | Collations (`i;ascii-casemap`, `i;octet`) |
| [RFC 5051](https://www.rfc-editor.org/rfc/rfc5051) | `i;unicode-casemap` |
| [RFC 5689](https://www.rfc-editor.org/rfc/rfc5689) | Extended MKCOL |
| [RFC 6764](https://www.rfc-editor.org/rfc/rfc6764) | `/.well-known/carddav` |
| [RFC 6578](https://www.rfc-editor.org/rfc/rfc6578) | `sync-collection` (shared) |

## Left to the builder

- Module layout (a `src/vcard/` module beside `src/ical/` is the expected shape), and how the sites in "Code that branches on kind" are structured.
- The `card_search` columns and normalisation, if spike 1 calls for the table.
- Admin page layout for address books.

## Calls made in this document

The author made these without the owner's sign-off. All are open to change:

- Slugs stay unique per user across calendars and address books, so event deduplication keys need no change.
- The default address book is called `contacts` (`addressbook` when that slug is taken).
- Events gain a `kind` field and stay at schema version 1.
- No vCard version conversion. `supported-address-data` advertises 3.0 only, so DAVx⁵ (which uploads 4.0 when the server lists it) writes 3.0 cards that Apple Contacts can read. PUTs of 4.0 cards (Thunderbird) are still accepted and stored as sent.
- An `address-data` request naming a version the card isn't stored in gets the stored card unchanged. RFC 6352 §5.1.1 says the server MUST refuse with `supported-address-data-conversion`, but refusing would hide a Thunderbird-made card from DAVx⁵ and Apple entirely. The deviation goes in `docs/decisions.md`. Spike 2 checks how DAVx⁵ and Apple Contacts handle a 4.0 card in a 3.0 multiget response.
- `text/x-vcard` is accepted as a `Content-Type` alias.
- `UID` is required, as RFC 6352 says; cards without one are refused.
- Groups are stored in whatever style the client uses, with no conversion between Apple's and vCard 4.0's.
- The decision on a search index table waits for spike 1, with a 2 s CPU threshold on the paid plan. `addressbook-query` isn't required to fit the free plan.
- The migration adds columns only. Default address books for existing users are created lazily, and the deploy script applies migrations before deploying.
- Cards share the calendar R2 threshold (256 KiB).
