import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { syncToken } from "../src/dav/sync";
import { publishChanges, republishPending, toEvent } from "../src/events/publish";
import { handle } from "../src/index";
import { runScheduled, EVERY_MINUTE } from "../src/cron";
import { cardDavReady, checkSchema, resetSchemaForTests, SchemaProbeError } from "../src/store/schema";
import { listCollections } from "../src/store/collections";
import { createUser } from "../src/store/users";
import { basic, call, makeEnv, userWithPassword } from "./helpers";
import { nowSeconds } from "../src/util/time";

const ics = { "Content-Type": "text/calendar; charset=utf-8" };
const ADMIN = basic("admin", "admin-secret-for-tests");
/** The statements of migrations/0002_carddav.sql, as read from the file by vitest.config.ts. */
function migration0002(): string[] {
  const m = env.TEST_MIGRATIONS.find((x) => x.name.includes("0002_carddav"));
  if (!m) throw new Error("migration 0002_carddav not found in TEST_MIGRATIONS");
  return m.queries;
}

async function columnNames(table: string): Promise<string[]> {
  const { results } = await env.DB.prepare(`SELECT name FROM pragma_table_info('${table}')`).all<{ name: string }>();
  return results.map((r) => r.name);
}

/** Put the migration's columns back whatever state a test left the tables in. */
async function restoreColumns() {
  for (const query of migration0002()) {
    const m = /ALTER TABLE (\w+) ADD COLUMN (\w+)/.exec(query);
    if (!m) throw new Error(`unexpected statement in migration 0002: ${query}`);
    if (!(await columnNames(m[1]!)).includes(m[2]!)) await env.DB.prepare(query).run();
  }
}

/** Take the migration's columns away again, leaving a database in the shape migration 0001 made. */
async function dropMigrationColumns() {
  for (const query of migration0002()) {
    const m = /ALTER TABLE (\w+) ADD COLUMN (\w+)/.exec(query)!;
    if ((await columnNames(m[1]!)).includes(m[2]!)) await env.DB.prepare(`ALTER TABLE ${m[1]} DROP COLUMN ${m[2]}`).run();
  }
}

afterEach(restoreColumns);

describe("new users", () => {
  it("new users get calendar, tasks and contacts", async () => {
    const { env: e, queue } = makeEnv();
    await checkSchema(e.DB);
    const { user } = await createUser(e.DB, "alice", { actor: "admin", at: nowSeconds() });
    const colls = await listCollections(e.DB, user.id);
    expect(colls.map((c) => c.slug)).toEqual(["calendar", "contacts", "tasks"]);
    const contacts = colls.find((c) => c.slug === "contacts")!;
    expect(contacts.kind).toBe("addressbook");
    expect(contacts.components).toBe("VCARD");
    expect(contacts.displayname).toBe("Contacts");
    const row = await e.DB.prepare("SELECT addressbook_provisioned AS p FROM users WHERE id = ?").bind(user.id).first<{ p: number }>();
    expect(row!.p).toBe(1);

    const keys = (await e.DB.prepare("SELECT collection_id, revision FROM changes").all<{ collection_id: number; revision: number }>()).results;
    await publishChanges(e, keys);
    expect(queue.sent.map((ev) => [ev.type, ev.collection, ev.kind]).sort()).toEqual([
      ["collection.created", "calendar", "calendar"],
      ["collection.created", "contacts", "addressbook"],
      ["collection.created", "tasks", "calendar"],
    ]);
  });

  it("listCollections filters by kind", async () => {
    const { env: e } = makeEnv();
    await checkSchema(e.DB);
    const { user } = await createUser(e.DB, "alice", { actor: "admin", at: nowSeconds() });
    expect((await listCollections(e.DB, user.id, "calendar")).map((c) => c.slug)).toEqual(["calendar", "tasks"]);
    expect((await listCollections(e.DB, user.id, "addressbook")).map((c) => c.slug)).toEqual(["contacts"]);
  });
});

describe("schema probe failure", () => {
  const broken = {
    prepare() {
      throw new Error("probe failed");
    },
  } as unknown as D1Database;

  it("throws without caching, then succeeds once the probe works", async () => {
    resetSchemaForTests();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(checkSchema(broken)).rejects.toBeInstanceOf(SchemaProbeError);
      expect(cardDavReady()).toBe(false);
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
    expect(await checkSchema(env.DB)).toBe(true);
    expect(cardDavReady()).toBe(true);
  });

  it("answers a request 503 with Retry-After instead of serving as schema-off", async () => {
    resetSchemaForTests();
    const { env: e } = makeEnv();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const req = new Request("https://cal.example.com/dav/", { method: "PROPFIND", headers: { Depth: "0" } });
      const res = await handle(req, { ...e, DB: broken }, { waitUntil: () => {} });
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBeTruthy();
    } finally {
      log.mockRestore();
    }
  });

  it("skips a cron run instead of republishing without kind", async () => {
    resetSchemaForTests();
    const { env: e, queue } = makeEnv();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(runScheduled(EVERY_MINUTE, { ...e, DB: broken }, Date.now())).resolves.toBeUndefined();
      await expect(runScheduled("0 3 * * *", { ...e, DB: broken }, Date.now())).resolves.toBeUndefined();
      expect(log).toHaveBeenCalled();
      expect(queue.sent).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });
});

describe("schema probe columns", () => {
  it("treats each missing migration 0002 column as schema-off", async () => {
    for (const [table, column] of [
      ["collections", "kind"],
      ["users", "addressbook_provisioned"],
      ["users", "addressbook_home_props"],
    ] as const) {
      await env.DB.prepare(`ALTER TABLE ${table} DROP COLUMN ${column}`).run();
      resetSchemaForTests();
      expect(await checkSchema(env.DB), column).toBe(false);
      await restoreColumns();
      resetSchemaForTests();
      expect(await checkSchema(env.DB), `${column} restored`).toBe(true);
    }
  });
});

describe("schema-off mode", () => {
  it("serves calendars", async () => {
    await env.DB.prepare("ALTER TABLE collections DROP COLUMN kind").run();
    await env.DB.prepare("ALTER TABLE users DROP COLUMN addressbook_provisioned").run();
    resetSchemaForTests();
    const { env: e, queue } = makeEnv();
    expect(await checkSchema(e.DB)).toBe(false);
    expect(cardDavReady()).toBe(false);

    const { auth } = await userWithPassword(e);
    const pf = await call(e, "PROPFIND", "/dav/calendars/alice/", { auth, headers: { Depth: "1" } });
    expect(pf.status).toBe(207);
    const text = await pf.text();
    expect(text).toContain("/dav/calendars/alice/calendar/");
    expect(text).toContain("/dav/calendars/alice/tasks/");
    expect(text).not.toContain("contacts");

    const body = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\nBEGIN:VEVENT\r\nUID:u1\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:20260101T100000Z\r\nSUMMARY:x\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    const put = await call(e, "PUT", "/dav/calendars/alice/calendar/u1.ics", { auth, headers: { ...ics, "If-None-Match": "*" }, body });
    expect(put.status).toBe(201);
    const ev = queue.sent.find((m) => m.type === "object.created")!;
    expect(ev).toBeDefined();
    expect("kind" in ev).toBe(false);

    const created = await call(e, "POST", "/admin/api/users", {
      auth: ADMIN,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "bob" }),
    });
    expect(created.status).toBeLessThan(300);
    const n = await e.DB.prepare("SELECT COUNT(*) AS n FROM collections c JOIN users u ON u.id = c.user_id WHERE u.username = 'bob'").first<{ n: number }>();
    expect(n!.n).toBe(2);

    await expect(runScheduled(EVERY_MINUTE, e, Date.now())).resolves.toBeUndefined();
    await expect(runScheduled("0 3 * * *", e, Date.now())).resolves.toBeUndefined();

    await restoreColumns();
    const next = await call(e, "PROPFIND", "/dav/calendars/alice/", { auth, headers: { Depth: "1" } });
    expect(next.status).toBe(207);
    expect(cardDavReady()).toBe(true);
  });
});

describe("events from old code", () => {
  it("have no kind", () => {
    const ev = toEvent({
      collection_id: 1,
      revision: 2,
      type: "object.created",
      object_name: "a.ics",
      uid: "u",
      component: "VEVENT",
      etag: "e",
      actor: "x",
      at: 1000,
      username: "alice",
      slug: "calendar",
    });
    expect("kind" in ev).toBe(false);
    expect(ev.component).toBe("VEVENT");
  });

  it("are published with kind calendar once migration 0002 is applied", async () => {
    const { env: e, queue } = makeEnv();
    const { user } = await createUser(e.DB, "alice", { actor: "admin", at: nowSeconds() });
    const coll = (await listCollections(e.DB, user.id, "calendar"))[0]!;
    // the INSERT old code runs (batch.ts at the base commit): it names no kind column
    const [row] = (
      await e.DB.batch([
        e.DB.prepare("UPDATE collections SET sync_revision = sync_revision + 1 WHERE id = ?").bind(coll.id),
        e.DB
          .prepare(
            `INSERT INTO changes (collection_id, revision, type, object_name, uid, component, etag, actor, at)
             SELECT id, sync_revision, ?, ?, ?, ?, ?, ?, ? FROM collections WHERE id = ?
             RETURNING collection_id, revision`,
          )
          .bind("object.created", "a.ics", "u1", "VEVENT", '"e1"', "app1", 1000, coll.id),
      ])
    )[1]!.results as { collection_id: number; revision: number }[];
    await publishChanges(e, [row!]);
    expect(queue.sent).toEqual([
      {
        v: 1,
        id: `${coll.id}:${row!.revision}`,
        type: "object.created",
        user: "alice",
        collection: "calendar",
        kind: "calendar",
        revision: row!.revision,
        actor: "app1",
        at: "1970-01-01T00:16:40Z",
        object: "a.ics",
        uid: "u1",
        component: "VEVENT",
        etag: '"e1"',
      },
    ]);
  });
});

describe("migration 0002 on a populated 0001 database", () => {
  it("keeps sync tokens and ETags and gives pending events kind calendar", async () => {
    await dropMigrationColumns();
    resetSchemaForTests();
    expect(await checkSchema(env.DB)).toBe(false);
    const { env: e, queue } = makeEnv();

    // a 0001-shaped database: one user, two calendars, objects, published and unpublished changes
    await env.DB.prepare("INSERT INTO users (id, username, is_admin, created_at) VALUES (1, 'alice', 0, 100)").run();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO collections (id, user_id, slug, displayname, components, sync_revision, created_at, updated_at)
         VALUES (10, 1, 'calendar', 'Calendar', 'VEVENT', 3, 100, 100), (11, 1, 'tasks', 'Tasks', 'VTODO', 2, 100, 100)`,
      ),
      env.DB.prepare(
        `INSERT INTO objects (collection_id, name, uid, etag, component, body_inline, size, created_at, updated_at)
         VALUES (10, 'a.ics', 'ua', '"ea"', 'VEVENT', 'x', 1, 100, 100),
                (10, 'b.ics', 'ub', '"eb"', 'VEVENT', 'y', 1, 100, 100),
                (11, 't.ics', 'ut', '"et"', 'VTODO', 'z', 1, 100, 100)`,
      ),
      env.DB.prepare(
        `INSERT INTO changes (collection_id, revision, type, object_name, uid, component, etag, actor, at, published) VALUES
           (10, 1, 'collection.created', NULL, NULL, NULL, NULL, 'admin', 100, 1),
           (10, 2, 'object.created', 'a.ics', 'ua', 'VEVENT', '"ea"', 'app1', 101, 0),
           (10, 3, 'object.created', 'b.ics', 'ub', 'VEVENT', '"eb"', 'app1', 102, 0),
           (11, 1, 'collection.created', NULL, NULL, NULL, NULL, 'admin', 100, 0),
           (11, 2, 'object.created', 't.ics', 'ut', 'VTODO', '"et"', 'app1', 103, 0)`,
      ),
    ]);

    const snapshot = async () => ({
      tokens: (await env.DB.prepare("SELECT id, sync_revision, pruned_revision FROM collections ORDER BY id").all<{ id: number; sync_revision: number; pruned_revision: number }>()).results.map(
        (c) => syncToken(c) + `/${c.pruned_revision}`,
      ),
      etags: (await env.DB.prepare("SELECT collection_id, name, etag FROM objects ORDER BY collection_id, name").all()).results,
    });
    const before = await snapshot();
    // the events the old code would publish for the pending rows
    expect(await republishPending(e, 1000, 0)).toBe(4);
    const oldEvents = queue.sent.map((ev) => ev);
    expect(oldEvents).toHaveLength(4);
    expect(oldEvents.every((ev) => !("kind" in ev))).toBe(true);
    await env.DB.prepare("UPDATE changes SET published = 0 WHERE NOT (collection_id = 10 AND revision = 1)").run();
    queue.sent.length = 0;

    for (const query of migration0002()) await env.DB.prepare(query).run();
    resetSchemaForTests();
    expect(await checkSchema(env.DB)).toBe(true);

    expect(await snapshot()).toEqual(before);
    expect(await republishPending(e, 1000, 0)).toBe(4);
    expect(queue.sent).toEqual(oldEvents.map((ev) => ({ ...ev, kind: "calendar" })));
    const kinds = await env.DB.prepare("SELECT DISTINCT kind FROM collections").all<{ kind: string }>();
    expect(kinds.results).toEqual([{ kind: "calendar" }]);
  });
});
