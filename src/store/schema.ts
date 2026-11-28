/**
 * Whether migration 0002 (collections.kind, users.addressbook_provisioned,
 * users.addressbook_home_props) has
 * been applied. Only a positive answer is cached, so an isolate switches to
 * CardDAV on its first request after the migration lands.
 */
let ready = false;
let last = false;

/** The probe itself failed (D1 error), as opposed to succeeding and finding columns missing. */
export class SchemaProbeError extends Error {
  constructor(cause: unknown) {
    super("schema probe failed", { cause });
  }
}

export async function checkSchema(db: D1Database): Promise<boolean> {
  if (ready) return true;
  let row: { kind: number; flag: number; props: number } | null;
  try {
    row = await db
      .prepare(
        `SELECT
           EXISTS (SELECT 1 FROM pragma_table_info('collections') WHERE name = 'kind') AS kind,
           EXISTS (SELECT 1 FROM pragma_table_info('users') WHERE name = 'addressbook_provisioned') AS flag,
           EXISTS (SELECT 1 FROM pragma_table_info('users') WHERE name = 'addressbook_home_props') AS props`,
      )
      .first<{ kind: number; flag: number; props: number }>();
  } catch (e) {
    // A failed probe says nothing about the columns. Serving as schema-off could list
    // address books as calendars or republish card events without a kind, so the caller
    // answers 503 (fetch) or skips the run (cron); the next call probes again.
    console.error("schema check failed", e);
    last = false;
    throw new SchemaProbeError(e);
  }
  last = row !== null && row.kind === 1 && row.flag === 1 && row.props === 1;
  if (last) ready = true;
  return last;
}

/** The last result of `checkSchema` in this isolate. */
export const cardDavReady = (): boolean => last;

export function resetSchemaForTests(): void {
  ready = false;
  last = false;
}
