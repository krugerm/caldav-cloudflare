# CalDAV on Cloudflare

A CalDAV and CardDAV server for calendars, tasks and contacts that runs entirely on your own Cloudflare account: one Worker, a D1 database, an R2 bucket and a Queue. There is no server to run, patch or back up by hand. It fills the same role as Radicale or Baïkal.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/krugerm/caldav-cloudflare)

- Events (VEVENT), tasks (VTODO) and journals (VJOURNAL), for multiple users with multiple collections each.
- Contacts (vCard 3.0 and 4.0) in address books, with `addressbook-query` and `addressbook-multiget`. Cards are stored exactly as sent, with no conversion between vCard versions.
- Efficient sync: strong ETags, `getctag`, and RFC 6578 `sync-collection`.
- Server-side time-range queries with recurrence (RRULE, RDATE, EXDATE, overrides, time zones).
- Objects are stored exactly as the client sent them and returned byte-for-byte.
- A change event on a Queue for every write, from any client, for other apps to consume.
- Per-device app passwords, optionally limited to some collections or to read-only access.
- MIT licensed.

## Deploy

### With the button

The Deploy to Cloudflare button above forks the repository into your GitHub account, creates the D1 database, R2 bucket and Queue, and asks for two secrets:

- `ADMIN_USERNAME`: the admin login and the first user's name.
- `ADMIN_PASSWORD`: a long random string. It protects `/admin` and is never used by calendar clients.

The repository's `deploy` script (`scripts/deploy.sh`) applies the D1 migrations, then deploys. On the very first deploy the database doesn't exist yet, so the script deploys first and migrates second. Any other migration failure stops the script before it deploys.

Workers Builds, which builds the fork, reads the `deploy` script from `package.json` and pre-fills `npm run deploy` as the deploy command. Check **Settings > Build > Deploy command** on the Worker in the Cloudflare dashboard. If it says `npx wrangler deploy`, change it to `npm run deploy`; otherwise the migrations never run. If `/admin` shows a banner saying migration 0002 hasn't been applied, or reports a missing table, apply them once with `npx wrangler d1 migrations apply DB --remote`.

### By hand

```sh
git clone https://github.com/krugerm/caldav-cloudflare && cd caldav-cloudflare
npm install
npx wrangler login
npx wrangler secret put ADMIN_USERNAME
npx wrangler secret put ADMIN_PASSWORD
npm run deploy        # applies migrations, then wrangler deploy (first run: deploy creates D1, R2 and the Queue, then migrates)
```

`wrangler deploy` creates the `caldav` database, `caldav-bodies` bucket and `caldav-changes` queue on the first run. To use existing resources, add their ids to `wrangler.jsonc`.

To use your own domain, add a custom domain or route to the Worker in the Cloudflare dashboard. Clients need HTTPS, which Cloudflare provides.

## Set up users and devices

1. Open `https://<your-worker>/admin` and log in with the admin secrets.
2. Create a user. Each new user gets a `calendar` collection for events, a `tasks` collection for tasks and a `contacts` address book.
3. Issue an app password for each device, labelled with the device name. The password is shown once.
4. Add the account on the device:

| Client | Settings |
|---|---|
| Apple Calendar and Reminders (macOS, iOS) | Add a CalDAV account. Server `https://<your-worker>/`, username, app password. |
| DAVx⁵ (Android, with Tasks.org or jtx Board) | Log in with URL and user name. Base URL `https://<your-worker>/`. |
| Thunderbird | New calendar, on the network, location `https://<your-worker>/`, username, app password. |
| Apple Contacts (macOS, iOS) | Add a CardDAV account. Server `https://<your-worker>/`, username, app password. |
| DAVx⁵ contacts (Android) | The same DAVx⁵ account as above; turn on contact sync for the address books it lists. |
| Thunderbird address book | New address book, add a CardDAV address book, username `<user>`, location `https://<your-worker>/`. |

Clients find the account through `/.well-known/caldav` and `/.well-known/carddav`. The URL layout is:

| Resource | URL |
|---|---|
| Principal | `/dav/principals/<user>/` |
| Calendar home | `/dav/calendars/<user>/` |
| Collection | `/dav/calendars/<user>/<collection>/` |
| Object | `/dav/calendars/<user>/<collection>/<name>.ics` |
| Address book home | `/dav/addressbooks/<user>/` |
| Address book | `/dav/addressbooks/<user>/<addressbook>/` |
| Card | `/dav/addressbooks/<user>/<addressbook>/<name>.vcf` |

### Creating calendars, task lists and address books

Create new collections and address books on the admin page. Apple Calendar and Reminders create calendars and lists with the `MKCALENDAR` method, which the Workers runtime rejects before the request reaches the server, so "New Calendar" and "New List" fail on Apple devices. DAVx⁵ creates collections and address books with extended `MKCOL`, which works. See `docs/decisions.md` (D-010).

### Groups

Clients store contact groups in two incompatible ways, and the server keeps cards as sent. Apple Contacts makes a group a separate card (`X-ADDRESSBOOKSERVER-KIND:group`); vCard 4.0 clients use `KIND:group`; DAVx⁵ can also use `CATEGORIES` on each contact. A group made in one style shows up as a plain contact, or not at all, in a client that uses another. When Apple devices share the account with DAVx⁵, set DAVx⁵'s account setting for groups to "groups are separate vCards".

## Limitations

- **Scheduling:** no invitations, inbox or outbox (RFC 6638 / iMIP). Thunderbird sends invitations from your mail account instead.
- **Not included:** sharing between users, ACL editing, principal search, a web calendar.
- **One address book in Apple Contacts:** Apple Contacts shows the first address book of the account (`contacts` by default) and can't create address books. Create more on the admin page and use them from DAVx⁵ or Thunderbird.
- **No vCard conversion:** cards are stored and returned as sent, whatever `version` (3.0 or 4.0; other values get `supported-address-data`) a client asks for in `address-data`. The server advertises vCard 3.0 only (Apple Contacts stops syncing against a server that advertises 4.0), and accepts 4.0 cards without converting them. Group styles differ between clients (see Groups).
- **METHOD property:** objects carrying `METHOD` (iTIP messages such as `METHOD:PUBLISH`) are refused with `403`, as RFC 4791 §4.1 requires. Import such files by removing the `METHOD` line first.
- **Partial retrieval:** `calendar-data` ignores `comp` and `prop` selectors and returns whole components. `expand` and `limit-recurrence-set` are supported.
- **Free plan:** normal syncing (sync-collection and multiget) fits the free plan's CPU limit. Time-range queries over many open-ended recurring items need the paid plan: a one-month query over 300 recurring series costs about 1.7 s of CPU (`docs/spikes.md`). Contacts: syncing 10 typical cards fits, but fetching 10 cards that carry 1 MB photos costs about 12 ms of CPU and needs the paid plan, as do large `addressbook-query` searches (`docs/decisions.md`, D-025).

## Upgrading from a CalDAV-only release

- The `deploy` script runs the D1 migrations before it deploys, so the new schema is in place when the new code goes live and calendar sync keeps working throughout. A deploy that skips the script (a plain `wrangler deploy`) is safe too: until the migration lands the Worker behaves as the previous release, `/admin` shows a banner, and the address-book area answers `503`.
- Each existing user gets a `contacts` address book on their first request after the upgrade (called `addressbook` if a collection named `contacts` exists). A user who deletes it doesn't get it back.
- Existing full-access app passwords now reach contacts. Revoke any that shouldn't, and issue scoped passwords (limited to some collections, or read-only) for other uses.
- Rolling the Worker back to a release without CardDAV is unsupported once an address book exists, because the old code lists address books in the calendar home as calendars. To recover, deploy this release again.
- During a deploy, old isolates can keep serving for a few seconds after the new ones have provisioned `contacts`. Until they drain, the old code lists that book in the calendar home as a calendar; old-code PUTs into it are refused.
- Event consumers: see the change to the event stream below.

## Event stream

Every successful write (object created, updated or deleted; collection created, updated or deleted) puts one message on the `caldav-changes` Queue after the database commit:

```json
{
  "v": 1,
  "id": "17:1234",
  "type": "object.updated",
  "user": "alice",
  "kind": "calendar",
  "collection": "tasks",
  "object": "milk.ics",
  "uid": "6C9E1F4A-2B3D-4E5F-8A7B-9C0D1E2F3A4B",
  "component": "VTODO",
  "etag": "\"4f6c0a1b2c3d4e5f60718293a4b5c6d7\"",
  "revision": 1234,
  "actor": "ap_Xk2c9Qe1v0Tz",
  "at": "2026-10-17T09:00:00Z"
}
```

- `type` is one of `object.created`, `object.updated`, `object.deleted`, `collection.created`, `collection.updated`, `collection.deleted`. Collection events have no `object`, `uid`, `component` or `etag`; deletions have no `etag`.
- `kind` is `"calendar"` or `"addressbook"`, the kind of the collection. Contact events use the same queue and have `component: "VCARD"` and `kind: "addressbook"`. The filter for contacts is `kind === "addressbook"`: collection events carry no `component`, so filtering on `component` misses them. An object event with no `kind` is a calendar event (an old Worker version, the old cron or a database without the migration publishes without it). During an upgrade, a `collection.*` event with no `kind` may be an address book; resolve it with a PROPFIND of `/dav/addressbooks/<user>/<collection>/`. After the upgrade, consumers receive `collection.created` for each new default address book and `VCARD` object events; skip them if you only want calendars. `v` stays 1.
- Messages carry identifiers only. To read content, GET the object or use `calendar-multiget` (`addressbook-multiget` for cards) with an app password, scoped to the collections you consume and read-only if you don't write.
- Delivery is at least once and may arrive out of order. `revision` increases per collection: keep the highest revision seen per `(collection, object)` and drop any event for that object with an older or equal revision.
- `actor` is the id of the app password that made the change (`admin` for admin-page changes), so a consumer can skip echoes of its own writes.
- A MOVE produces two events: `object.deleted` at the old address and `object.created` (or `object.updated`) at the new one.
- If sending fails after the commit, a cron job re-sends unpublished changes every minute. A change that fails 10 times is parked so it can't hold up the others; find parked changes with `SELECT * FROM changes WHERE published = 0 AND publish_attempts >= 10` and reset `publish_attempts` to retry them. A consumer that falls behind can also catch up with `sync-collection` from its last sync token.

Consume the queue from another Worker with a queue consumer binding, or with an HTTP pull consumer.

## Configuration

Variables in `wrangler.jsonc`:

| Variable | Default | Meaning |
|---|---|---|
| `QUOTA_BYTES` | 1 GiB | Per-user quota reported in `quota-available-bytes` (reported only, not enforced). App passwords limited to some collections see usage of those collections only, and no remaining space |
| `MAX_OBJECT_BYTES` | 10 MiB | Largest calendar object or card accepted |
| `R2_THRESHOLD_BYTES` | 256 KiB | Bodies at or above this size are stored in R2 instead of D1 |
| `CHANGE_RETENTION_DAYS` | 90 | How long the change log is kept; older sync tokens force a full resync |

Secrets: `ADMIN_USERNAME`, `ADMIN_PASSWORD`.

Crons: every minute (re-send unpublished events) and daily at 03:17 UTC (prune the change log, delete unreferenced R2 bodies).

## Admin API

The admin page's operations are also available as JSON, with the admin credentials over Basic auth:

```sh
A="admin:$ADMIN_PASSWORD"; H="https://<your-worker>"
curl -u "$A" "$H/admin/api/users"
curl -u "$A" -H 'Content-Type: application/json' -d '{"username":"bob"}' "$H/admin/api/users"
curl -u "$A" -H 'Content-Type: application/json' -d '{"label":"sync bot","scope":{"access":"read","collections":["tasks"]}}' "$H/admin/api/users/bob/passwords"
curl -u "$A" -X DELETE "$H/admin/api/users/bob/passwords/ap_..."
curl -u "$A" -H 'Content-Type: application/json' -d '{"slug":"work","displayname":"Work","components":["VEVENT","VTODO"]}' "$H/admin/api/users/bob/collections"
curl -u "$A" -H 'Content-Type: application/json' -d '{"slug":"clients","displayname":"Clients","kind":"addressbook"}' "$H/admin/api/users/bob/collections"
curl -u "$A" -X DELETE "$H/admin/api/users/bob/collections/work"
curl -u "$A" -X DELETE "$H/admin/api/users/bob"   # only once bob has no collections
```

## Development

```sh
npm install
cp .dev.vars.example .dev.vars
npm run dev                  # local D1, R2 and Queue under wrangler dev
npm test                     # unit and protocol tests in the Workers runtime (Vitest)
npm run test:integration     # tsdav against a real wrangler dev
npm run typecheck
```

Layout:

| Path | What |
|---|---|
| `src/dav/` | WebDAV/CalDAV: routing, properties, PROPFIND, PROPPATCH, MKCOL, objects, MOVE, REPORTs, XML |
| `src/ical/` | iCalendar validation, index spans, time-range matching with recurrence, query filters |
| `src/vcard/` | vCard parsing, validation and `addressbook-query` filters |
| `src/store/` | D1 and R2 access; every write is one `db.batch()` |
| `src/events/` | Event schema and publishing |
| `src/admin/` | Admin page and JSON API |
| `src/auth/` | Basic auth with app passwords, scopes |
| `migrations/` | D1 schema |
| `tests/fixtures/` | iCalendar objects from RFC examples and client styles, checked byte-for-byte |
| `docs/` | Spike results, design decisions, client compatibility checklist |

The design is in `2026-10-17-caldav-cloudflare-design.md`. Decisions made during the build, where the design was silent or had to change, are in `docs/decisions.md`.

## License

MIT. See `LICENSE`.
