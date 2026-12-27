/**
 * list_contacts: one organisation's contacts, so a contact's id can be found for update_asset_links.
 * Names, titles and ids only: email addresses, phone numbers and notes are never returned.
 */
import { readOrgRows } from "./org-rows.js";
import { fail, ok, type RawClient, type ToolResult } from "./flexible-asset-update.js";

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** A contact's full name; "" when it has none. Not for a contact that may be restricted. */
export const contactName = (a: Record<string, unknown>): string =>
  text(a["name"]) || [text(a["first-name"]), text(a["last-name"])].filter(Boolean).join(" ");

export async function listContacts(client: RawClient, args: Record<string, unknown> | undefined): Promise<ToolResult> {
  const org = String(args?.["organization_id"] ?? "");
  if (!/^[1-9]\d*$/.test(org)) return fail("organization_id must be a positive integer");
  const wanted = args?.["name"];
  if (wanted !== undefined && wanted !== null && typeof wanted !== "string") return fail("name must be text");
  const needle = text(wanted).toLowerCase();

  const { visible, hidden, unattributed: dropped } = await readOrgRows(client, org, "contacts");
  const reports = (key: string) => visible.filter((r) => typeof r.attributes?.[key] === "boolean").length;

  // IT Glue does not document how its own name filters match, so matching is done here.
  const contacts = visible
    .map((r) => {
      const a = r.attributes ?? {};
      return {
        id: String(r.id),
        name: contactName(a),
        title: text(a["title"]) || null,
        contact_type: text(a["contact-type-name"]) || null,
        location: text(a["location-name"]) || null,
        ...(a["archived"] === true ? { archived: true } : {}),
        url: a["resource-url"] ?? null,
      };
    })
    .filter((c) => c.name.toLowerCase().includes(needle))
    .sort((a, b) => a.name.localeCompare(b.name));

  return ok({
    organization_id: org,
    count: contacts.length,
    contacts,
    flags_reported: { of: visible.length, restricted: reports("restricted"), archived: reports("archived") },
    ...(hidden > 0 ? { _hidden_restricted: hidden } : {}),
    ...(dropped > 0
      ? { _dropped_rows: dropped, warning: `INCOMPLETE: IT Glue returned ${dropped} row(s) that are not marked as belonging to this organisation, so they were left out. Check the list in IT Glue.` }
      : {}),
    note: "Names, titles and ids only. Email addresses, phone numbers and notes are in IT Glue. flags_reported counts the contacts for which IT Glue returned each flag; a contact is linkable only when it reports the restricted flag.",
  });
}
