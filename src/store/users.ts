import { randomToken, sha256Hex } from "../util/crypto";
import { guard, runBatch } from "./batch";
import { createCollectionStatements } from "./collections";
import { cardDavReady } from "./schema";

export interface UserRow {
  id: number;
  username: string;
  is_admin: number;
  created_at: number;
  /** Present only once migration 0002 is applied and the row was read with it. */
  addressbook_provisioned?: number;
}

export interface AppPasswordRow {
  id: string;
  user_id: number;
  label: string;
  scope_json: string | null;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

/** Usernames appear in URLs; keep them to a safe, case-sensitive set. */
export const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;

/** Collections every new user starts with: one for events, one for tasks. */
const DEFAULT_COLLECTIONS = [
  { slug: "calendar", components: ["VEVENT"] as const, displayname: "Calendar" },
  { slug: "tasks", components: ["VTODO"] as const, displayname: "Tasks" },
];

/** The address book new users get once migration 0002 is applied. */
export const DEFAULT_ADDRESS_BOOK = { slug: "contacts", fallbackSlug: "addressbook", displayname: "Contacts" } as const;

/** Random positive id below 2^48, exact in a JS number and in SQLite INTEGER. */
function randomId(): number {
  const [hi, lo] = crypto.getRandomValues(new Uint32Array(2));
  return (hi! & 0xffff) * 2 ** 32 + lo! || 1;
}

const userColumns = () => `id, username, is_admin, created_at${cardDavReady() ? ", addressbook_provisioned" : ""}`;

/** The address-book home's dead properties as stored JSON (D-026 items 1-2); `{}` before migration 0002. */
export async function getAddressBookHomeProps(db: D1Database, userId: number): Promise<string> {
  if (!cardDavReady()) return "{}";
  const row = await db.prepare("SELECT addressbook_home_props AS p FROM users WHERE id = ?").bind(userId).first<{ p: string }>();
  return row?.p ?? "{}";
}

/**
 * Replace the home's dead properties. `before` is the JSON as read: the batch fails
 * if a concurrent PROPPATCH changed it since, so no update is lost (D-020).
 */
export function updateAddressBookHomePropsStatements(
  db: D1Database,
  userId: number,
  before: string,
  dead: Record<string, string>,
): D1PreparedStatement[] {
  return [
    guard(db, "EXISTS (SELECT 1 FROM users WHERE id = ? AND addressbook_home_props = ?)", userId, before),
    db.prepare("UPDATE users SET addressbook_home_props = ? WHERE id = ?").bind(JSON.stringify(dead), userId),
  ];
}

export async function getUser(db: D1Database, username: string): Promise<UserRow | null> {
  return db.prepare(`SELECT ${userColumns()} FROM users WHERE username = ?`).bind(username).first<UserRow>();
}

export async function listUsers(db: D1Database): Promise<UserRow[]> {
  return (await db.prepare(`SELECT ${userColumns()} FROM users ORDER BY username`).all<UserRow>()).results;
}

export async function createUser(
  db: D1Database,
  username: string,
  opts: { isAdmin?: boolean; actor: string; at: number },
): Promise<{ user: UserRow; results: D1Result[] }> {
  if (!USERNAME_RE.test(username)) throw new Error("invalid username");
  // The id is chosen here so the user and their default collections go in one batch.
  const user: UserRow = { id: randomId(), username, is_admin: opts.isAdmin ? 1 : 0, created_at: opts.at };
  const ready = cardDavReady();
  if (ready) user.addressbook_provisioned = 1;
  const results = await runBatch(db, [
    ready
      ? db
          .prepare("INSERT INTO users (id, username, is_admin, created_at, addressbook_provisioned) VALUES (?, ?, ?, ?, 1)")
          .bind(user.id, user.username, user.is_admin, user.created_at)
      : db
          .prepare("INSERT INTO users (id, username, is_admin, created_at) VALUES (?, ?, ?, ?)")
          .bind(user.id, user.username, user.is_admin, user.created_at),
    ...DEFAULT_COLLECTIONS.flatMap((c) =>
      createCollectionStatements(db, user.id, c.slug, [...c.components], { displayname: c.displayname }, opts),
    ),
    ...(ready
      ? createCollectionStatements(
          db,
          user.id,
          DEFAULT_ADDRESS_BOOK.slug,
          ["VCARD"],
          { displayname: DEFAULT_ADDRESS_BOOK.displayname },
          opts,
          "addressbook",
        )
      : []),
  ]);
  return { user, results };
}

export async function deleteUser(db: D1Database, userId: number): Promise<void> {
  await db.prepare("DELETE FROM users WHERE id = ?").bind(userId).run();
}

export async function listAppPasswords(db: D1Database, userId: number): Promise<AppPasswordRow[]> {
  return (
    await db
      .prepare(
        "SELECT id, user_id, label, scope_json, created_at, last_used_at, revoked_at FROM app_passwords WHERE user_id = ? ORDER BY created_at",
      )
      .bind(userId)
      .all<AppPasswordRow>()
  ).results;
}

/** Issue an app password. The token is returned once and only its hash is stored. */
export async function issueAppPassword(
  db: D1Database,
  userId: number,
  label: string,
  scopeJson: string | null,
  at: number,
): Promise<{ id: string; token: string }> {
  const id = `ap_${randomToken(9)}`;
  const token = randomToken(24); // 192 bits
  await db
    .prepare("INSERT INTO app_passwords (id, user_id, label, token_hash, scope_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, userId, label, await sha256Hex(token), scopeJson, at)
    .run();
  return { id, token };
}

export async function revokeAppPassword(db: D1Database, userId: number, id: string, at: number): Promise<boolean> {
  const r = await db
    .prepare("UPDATE app_passwords SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
    .bind(at, id, userId)
    .run();
  return r.meta.changes > 0;
}
