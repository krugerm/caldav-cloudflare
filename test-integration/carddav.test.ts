import { DAVClient, type DAVAddressBook, type DAVObject } from "tsdav";
import { beforeAll, describe, expect, inject, it } from "vitest";

const baseUrl = inject("baseUrl");
const admin = inject("admin");
const adminAuth = "Basic " + Buffer.from(`${admin.username}:${admin.password}`).toString("base64");

async function adminApi<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${baseUrl}/admin/api${path}`, {
    method,
    headers: { Authorization: adminAuth, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

const card = (uid: string, fn: string, extra = "") =>
  `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:${fn}\r\nN:${fn.split(" ").reverse().join(";")};;;\r\n${extra}END:VCARD\r\n`;

describe("tsdav CardDAV against wrangler dev", () => {
  let client: DAVClient;
  let books: DAVAddressBook[];
  const contacts = () => books.find((b) => b.url.endsWith("/contacts/"))!;

  beforeAll(async () => {
    await adminApi("POST", "/users", { username: "cora" });
    const { token } = await adminApi<{ token: string }>("POST", "/users/cora/passwords", { label: "integration" });
    client = new DAVClient({
      serverUrl: baseUrl,
      credentials: { username: "cora", password: token },
      authMethod: "Basic",
      defaultAccountType: "carddav",
    });
    await client.login();
    books = await client.fetchAddressBooks();
  });

  it("discovers the address book home and lists the contacts book", () => {
    expect(client.account?.principalUrl).toBe(`${baseUrl}/dav/principals/cora/`);
    expect(client.account?.homeUrl).toBe(`${baseUrl}/dav/addressbooks/cora/`);
    expect(books.map((b) => new URL(b.url).pathname)).toEqual(["/dav/addressbooks/cora/contacts/"]);
    expect(contacts().displayName).toBe("Contacts");
  });

  it("creates, fetches, updates and deletes a vCard", async () => {
    const created = await client.createVCard({ addressBook: contacts(), filename: "ada.vcf", vCardString: card("ada", "Ada Lovelace") });
    expect(created.status).toBe(201);
    const etag = created.headers.get("etag");
    expect(etag).toBeTruthy();

    const cards = await client.fetchVCards({ addressBook: contacts() });
    const ada = cards.find((c) => c.url.endsWith("/ada.vcf"))!;
    expect(ada.etag).toBe(etag);
    expect(ada.data).toBe(card("ada", "Ada Lovelace"));

    const updated = await client.updateVCard({ vCard: { ...ada, data: card("ada", "Ada King", "EMAIL:ada@example.com\r\n") } });
    expect(updated.status).toBe(204);
    expect(updated.headers.get("etag")).not.toBe(etag);

    // a stale ETag is refused
    const stale = await client.updateVCard({ vCard: { ...ada, data: card("ada", "Ada Stale") } });
    expect(stale.status).toBe(412);

    const fresh = (await client.fetchVCards({ addressBook: contacts(), objectUrls: [ada.url] }))[0]!;
    expect(fresh.data).toContain("EMAIL:ada@example.com");

    expect((await client.deleteVCard({ vCard: fresh })).status).toBe(204);
    expect((await client.fetchVCards({ addressBook: contacts() })).some((c) => c.url.endsWith("/ada.vcf"))).toBe(false);
  });

  it("reports changes with smartCollectionSync", async () => {
    const names = (list: { url: string }[]) => list.map((o) => o.url.split("/").pop()).sort();
    const sync = (syncToken: string | undefined, objects: DAVObject[]) =>
      client.smartCollectionSync({
        collection: { ...contacts(), syncToken, objects, objectMultiGet: client.addressBookMultiGet },
        method: "webdav",
        detailedResult: true,
      });

    const first = await sync(undefined, []);
    expect(first.syncToken).toBeTruthy();
    expect(names(first.objects.created)).toEqual([]);

    await client.createVCard({ addressBook: contacts(), filename: "grace.vcf", vCardString: card("grace", "Grace Hopper") });
    await client.createVCard({ addressBook: contacts(), filename: "alan.vcf", vCardString: card("alan", "Alan Turing") });

    const second = await sync(first.syncToken, []);
    expect(names(second.objects.created)).toEqual(["alan.vcf", "grace.vcf"]);
    expect(second.objects.updated).toEqual([]);
    expect(second.objects.deleted).toEqual([]);
    expect(second.syncToken).not.toBe(first.syncToken);

    const all = await client.fetchVCards({ addressBook: contacts() });
    const grace = all.find((c) => c.url.endsWith("/grace.vcf"))!;
    await client.updateVCard({ vCard: { ...grace, data: card("grace", "Grace Murray Hopper") } });
    await client.deleteVCard({ vCard: all.find((c) => c.url.endsWith("/alan.vcf"))! });

    const third = await sync(second.syncToken, second.objects.created);
    expect(names(third.objects.updated)).toEqual(["grace.vcf"]);
    expect(names(third.objects.deleted)).toEqual(["alan.vcf"]);
    expect(third.objects.created).toEqual([]);
  });
});
