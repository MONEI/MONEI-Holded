import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { generatedDirectory } from "./compose.ts";
import { callHolded } from "./holded.ts";
import { isE2eWebhook } from "./webhooks.ts";

export type SeedData = {
  runId: string;
  appUrl: string;
  seriesId?: string;
  contactId?: string;
};

type Page<T> = { items: T[]; cursor: string | null; has_more: boolean };

// A smoke run against the local stack's tunnel keeps its own file, so it never cleans up the local run.
export const seedFile = new URL(process.env.E2E_APP_URL ? "smoke-seed.json" : "seed.json", generatedDirectory);

export async function readSeed(): Promise<SeedData> {
  return JSON.parse(await readFile(seedFile, "utf8")) as SeedData;
}

async function writeSeed(data: SeedData) {
  await mkdir(generatedDirectory, { recursive: true });
  await writeFile(seedFile, JSON.stringify(data, null, 2), { mode: 0o600 });
}

async function listAll<T>(path: string) {
  const items: T[] = [];
  const seen = new Set<string>();
  const separator = path.includes("?") ? "&" : "?";
  let query = "";
  for (;;) {
    const { data } = await callHolded<Page<T>>("GET", `${path}${query}`);
    items.push(...data.items);
    if (!data.has_more) return items;
    // Each page costs the shared monthly Holded quota: never loop on a cursor that does not move.
    if (!data.cursor || seen.has(data.cursor)) throw new TypeError(`Holded ${path} pagination returned no new cursor`);
    seen.add(data.cursor);
    query = `${separator}cursor=${encodeURIComponent(data.cursor)}`;
  }
}

/** Deletes the webhooks that earlier e2e runs left; any other webhook on the account stays. */
export async function deleteE2eWebhooks() {
  for (const { id, url } of await listAll<{ id: string; url: string }>("/webhooks?limit=100")) {
    if (!isE2eWebhook(url)) continue;
    await callHolded("DELETE", `/webhooks/${id}`, { allowedStatuses: [404] });
  }
}

/** Creates the run's numbering series and contact. The seed file is written after each create, so stop finds them. */
export async function seed(appUrl: string) {
  const data: SeedData = { runId: randomBytes(4).toString("hex"), appUrl };
  await deleteE2eWebhooks();
  await writeSeed(data);

  const series = await callHolded<{ id: string }>("POST", "/numbering-series/invoice", {
    body: { name: `E2E-${data.runId}`, format: `E2E-${data.runId}-%%%`, last: 0, verifactu_excluded: true },
  });
  data.seriesId = series.data.id;
  await writeSeed(data);

  const contact = await callHolded<{ id: string }>("POST", "/contacts", {
    body: { name: `E2E buyer ${data.runId}`, email: `e2e+${data.runId}@example.com`, type: "client" },
  });
  data.contactId = contact.data.id;
  await writeSeed(data);
  return data;
}

/**
 * Deletes what the run created. Approved invoices cannot be deleted or cancelled, so they stay with
 * their payments removed; their series is excluded from VeriFactu.
 */
export async function cleanUp({ seriesId, contactId }: SeedData) {
  await deleteE2eWebhooks();
  if (contactId) {
    const query = `/invoices?limit=200&contact_id=${contactId}`;
    const approved = await listAll<{ id: string; payments_total: string }>(`${query}&approval_status=approved`);
    for (const { id } of approved.filter(({ payments_total }) => Number(payments_total) !== 0)) {
      const invoice = await callHolded<{ payments_detail: { id: string }[] }>("GET", `/invoices/${id}`);
      for (const payment of invoice.data.payments_detail) {
        await callHolded("DELETE", `/payments/${payment.id}`, { allowedStatuses: [404] });
      }
    }
    for (const { id } of await listAll<{ id: string }>(`${query}&approval_status=draft`)) {
      await callHolded("DELETE", `/invoices/${id}`, { allowedStatuses: [404] });
    }
    await callHolded("DELETE", `/contacts/${contactId}`, { allowedStatuses: [404] });
  }
  if (seriesId) {
    await callHolded("DELETE", `/numbering-series/invoice/${seriesId}`, { allowedStatuses: [404] });
  }
}
