import type { AppEnv } from "../env";
import { publishChanges } from "../events/publish";
import { nowSeconds } from "../util/time";
import { guard, loggedRevisions, PreconditionFailed, runBatch, UniqueViolation } from "./batch";
import { createCollectionStatements, listCollections } from "./collections";
import { cardDavReady } from "./schema";
import { DEFAULT_ADDRESS_BOOK } from "./users";

/**
 * Give a user who predates migration 0002 their default address book, once.
 * The flag flips in the same batch as the book, so a book the user later
 * deletes is not re-created. Never throws: losing a race is expected, and any
 * other failure is logged and retried by the user's next request.
 */
export async function ensureAddressBook(env: AppEnv, userId: number): Promise<void> {
  if (!cardDavReady()) return;
  try {
    const taken = new Set((await listCollections(env.DB, userId)).map((c) => c.slug));
    const slug = [DEFAULT_ADDRESS_BOOK.slug, DEFAULT_ADDRESS_BOOK.fallbackSlug].find((s) => !taken.has(s));
    const results = await runBatch(env.DB, [
      guard(env.DB, "EXISTS (SELECT 1 FROM users WHERE id = ? AND addressbook_provisioned = 0)", userId),
      ...(slug
        ? createCollectionStatements(
            env.DB,
            userId,
            slug,
            ["VCARD"],
            { displayname: DEFAULT_ADDRESS_BOOK.displayname },
            { actor: "system", at: nowSeconds() },
            "addressbook",
          )
        : []),
      env.DB.prepare("UPDATE users SET addressbook_provisioned = 1 WHERE id = ?").bind(userId),
    ]);
    await publishChanges(env, loggedRevisions(results));
  } catch (e) {
    if (e instanceof PreconditionFailed || e instanceof UniqueViolation) return; // another request won
    console.error("address book provisioning failed", e);
  }
}
