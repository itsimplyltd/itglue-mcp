/** Every row of one kind that belongs to an organisation. Used by the contact and domain lists. */
import { isRestrictedItem } from "./restricted.js";
import type { RawClient, RawResource } from "./flexible-asset-update.js";

const PAGE_SIZE = 1000;
const MAX_PAGES = 10;

export interface OrgRows {
  /** This organisation's unrestricted rows. */
  visible: RawResource[];
  /** How many of its rows are restricted. */
  hidden: number;
  /** How many rows named another organisation, or none, and were left out. */
  unattributed: number;
}

/** Throws rather than return part of the list: a missing row could be the one that matters. */
export async function readOrgRows(client: Pick<RawClient, "getRaw">, orgId: string, kind: "contacts" | "domains"): Promise<OrgRows> {
  const all: RawResource[] = [];
  for (let page = 1; ; page++) {
    const doc = await client.getRaw(`/organizations/${orgId}/relationships/${kind}`, { page: { size: PAGE_SIZE, number: page } });
    const rows = Array.isArray(doc.data) ? doc.data : doc.data ? [doc.data] : [];
    all.push(...rows);
    const next = (doc as { meta?: Record<string, unknown> }).meta?.["next-page"];
    // A full page that names no next page may still not be the last, so the next one is asked for.
    if ((next === null || next === undefined || next === "") && rows.length < PAGE_SIZE) break;
    if (page >= MAX_PAGES) throw new Error(`organisation ${orgId} has more than ${PAGE_SIZE * MAX_PAGES} ${kind}`);
  }
  // Same-organisation check on every row: the path alone is never trusted.
  const own = all.filter((r) => String(r.attributes?.["organization-id"] ?? "") === orgId);
  const visible = own.filter((r) => !isRestrictedItem(r));
  return { visible, hidden: own.length - visible.length, unattributed: all.length - own.length };
}
