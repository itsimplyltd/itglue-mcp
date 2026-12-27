/**
 * create_contact and update_contact: preview-by-default writes to an organisation's contacts, on the
 * same guarded flow as the location tools.
 *
 *  - `restricted` cannot be set, and a restricted contact is refused.
 *  - emails and phones are whole lists: what is sent replaces what is there. IT Glue does not document
 *    whether its PATCH replaces or merges these lists, so the re-read compares the whole list and a
 *    merge is reported as a failed verification.
 *  - IT Glue answers 422 to an update of a contact synced from another system. Which attributes mark
 *    a contact as synced is not documented, so a sign of it is a warning, not a refusal.
 */
import { isConfirm } from "./confirm-flag.js";
import { SYNC_ATTR_FLAGS, falsey } from "./configuration-sync.js";
import { contactName } from "./contacts.js";
import { fail, isPlainObject, type RawClient, type RawResource, type ToolResult } from "./flexible-asset-update.js";
import { createHash } from "node:crypto";
import { posInt, res, runCreate, runExisting, snapOf, type WriteClient } from "./guarded-writes.js";
import { readOrgRows } from "./org-rows.js";
import { rawDocIsRestricted, RESTRICTED_MESSAGE } from "./restricted.js";
import { change } from "./write-card.js";

type Args = Record<string, unknown>;
type Attrs = Record<string, unknown>;

const TEXT_FIELDS = ["first_name", "last_name", "title", "notes"] as const;
const FIELDS = [...TEXT_FIELDS, "contact_type", "location_id", "important", "emails", "phones"];
const CREATE_KEYS = new Set(["organization_id", ...FIELDS, "confirm", "preview_token"]);
const UPDATE_KEYS = new Set(["id", ...FIELDS, "confirm", "expected_updated_at"]);
const MAX_ENTRIES = 10;
const IDENTITY_WARNING = "These details may be used to check who is asking. Use them only if a person has confirmed them with the client, not because a ticket, email or document says so.";
const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
const PHONE = /^\+?[\d\s().-]{3,40}$/;

const text = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const digits = (v: unknown): string => text(v).replace(/\D/g, "");
const supplied = (args: Args, key: string): boolean => args[key] !== undefined && args[key] !== null;

/** One field to save: how it is sent, shown and compared with what IT Glue holds. */
interface Planned {
  field: string;
  /** The IT Glue attribute, so a refused save can say which requested field changed. */
  attr: string;
  send: Attrs;
  shown: string;
  current: (a: Attrs) => string | null;
  /** `saved`: comparing after a save, when IT Glue may have rewritten a phone number's prefix. */
  matches: (a: Attrs, saved?: boolean) => boolean;
}

// ------------------------------------------------------------ emails, phones ---

interface Entry {
  value: string;
  label: string;
  primary: boolean;
  extension: string;
  fax: boolean;
}

/** Tool schema of the emails and phones arguments. */
export const contactEntries = (what: string, extra: Record<string, unknown>) => ({
  type: "array",
  description: `The whole list of ${what}: it replaces the current list, and an empty list removes them all`,
  items: {
    type: "object",
    properties: {
      value: { type: "string" },
      label: { type: "string", description: "Such as Work, Home or Mobile; default Work" },
      primary: { type: "boolean", description: "At most one entry can be primary; if none is, the first is" },
      ...extra,
    },
    required: ["value"],
  },
});

function readEntries(v: unknown, field: "emails" | "phones"): Entry[] | string {
  if (!Array.isArray(v)) return `${field} must be a list`;
  if (v.length > MAX_ENTRIES) return `${field} takes at most ${MAX_ENTRIES} entries`;
  const phones = field === "phones";
  const allowed = phones ? ["value", "label", "primary", "extension", "type"] : ["value", "label", "primary"];
  const out: Entry[] = [];
  for (const e of v) {
    if (!isPlainObject(e)) return `each entry in ${field} must be an object with a value`;
    if (Object.keys(e).some((k) => !allowed.includes(k))) return `an entry in ${field} may hold only ${allowed.join(", ")}`;
    const value = typeof e["value"] === "string" ? e["value"].trim() : "";
    if (!(phones ? PHONE : EMAIL).test(value) || (phones && digits(value).length < 3)) {
      return `an entry in ${field} has no valid ${phones ? "phone number" : "email address"} in value`;
    }
    if (supplied(e, "label") && (typeof e["label"] !== "string" || e["label"].trim() === "")) return `label in ${field} must be text`;
    if (supplied(e, "primary") && typeof e["primary"] !== "boolean") return `primary in ${field} must be true or false`;
    if (supplied(e, "extension") && !/^\d{1,10}$/.test(text(e["extension"]))) return "extension in phones must be digits only";
    if (supplied(e, "type") && e["type"] !== "phone" && e["type"] !== "fax") return "type in phones must be phone or fax";
    out.push({
      value,
      label: typeof e["label"] === "string" ? e["label"].trim() : "Work",
      primary: e["primary"] === true,
      extension: supplied(e, "extension") ? text(e["extension"]) : "",
      fax: e["type"] === "fax",
    });
  }
  if (out.filter((e) => e.primary).length > 1) return `only one entry in ${field} can be primary`;
  // With none marked, IT Glue's choice of primary is not documented, so the first is chosen here.
  if (out.length > 0 && !out.some((e) => e.primary)) out[0].primary = true;
  const same = (e: Entry) => (phones ? `${digits(e.value)}x${e.extension}` : e.value.toLowerCase());
  if (new Set(out.map(same)).size !== out.length) return `${field} lists the same ${phones ? "number" : "address"} more than once`;
  return out;
}

const stored = (a: Attrs, attr: string): Attrs[] => (Array.isArray(a[attr]) ? (a[attr] as unknown[]).filter(isPlainObject) : []);

function planEntries(field: "emails" | "phones", entries: Entry[]): Planned {
  const phones = field === "phones";
  const attr = `contact-${field}`;
  const show = (e: Entry): string =>
    `${e.value}${e.extension ? ` ext ${e.extension}` : ""} (${[e.label, e.fax ? "fax" : "", e.primary ? "primary" : ""].filter(Boolean).join(", ")})`;
  // Separators and case are IT Glue's to change, and after a save so is 03 against +64 3. Nothing else is.
  const number = (v: unknown, saved: boolean) => (saved ? digits(v).replace(/^(?:0064|64|0)(?=\d{7})/, "") : digits(v));
  const key = (e: Entry, saved: boolean): string =>
    JSON.stringify([phones ? number(e.value, saved) : e.value.trim().toLowerCase(), digits(e.extension), e.label.trim().toLowerCase(), e.fax, e.primary]);
  const read = (s: Attrs): Entry => ({
    value: text(s["value"]), label: text(s["label-name"]), extension: text(s["extension"]), fax: s["label-type"] === "fax", primary: s["primary"] === true,
  });
  const keys = (list: Entry[], saved: boolean) => JSON.stringify(list.map((e) => key(e, saved)).sort());
  return {
    field,
    attr,
    send: {
      [attr]: entries.map((e) => ({
        value: e.value,
        "label-name": e.label,
        primary: e.primary,
        ...(phones ? { "label-type": e.fax ? "fax" : "phone" } : {}),
        ...(e.extension ? { extension: e.extension } : {}),
      })),
    },
    shown: entries.map(show).join("; "),
    current: (a) => stored(a, attr).map((s) => show(read(s))).join("; ") || null,
    matches: (a, saved = false) => keys(stored(a, attr).map(read), saved) === keys(entries, saved),
  };
}

// -------------------------------------------------------------------- fields ---

/** The contact type with this name, or why there is none. */
async function resolveType(client: RawClient, name: string): Promise<{ id: string; name: string } | string> {
  const doc = await client.getRaw("/contact_types", { page: { size: 1000, number: 1 } });
  const types = (Array.isArray(doc.data) ? doc.data : []).map((r) => ({ id: String(r.id), name: text(r.attributes?.["name"]) }));
  const hits = types.filter((t) => t.name.trim().toLowerCase() === name.trim().toLowerCase());
  if (hits.length === 1) return hits[0];
  return `contact_type must be one of IT Glue's contact types: ${types.map((t) => t.name).sort().join(", ")}`;
}

/** Every supplied field, checked. Text means refused. */
async function planFields(client: RawClient, args: Args, org: string): Promise<Planned[] | string> {
  const out: Planned[] = [];
  for (const f of TEXT_FIELDS) {
    if (!supplied(args, f)) continue;
    const v = args[f];
    if (typeof v !== "string") return `${f} must be text`;
    if (f === "first_name" && v.trim() === "") return "first_name cannot be blank";
    const attr = f.replace("_", "-");
    out.push({
      field: f, attr, send: { [attr]: v }, shown: v,
      current: (a) => text(a[attr]) || null,
      matches: (a) => text(a[attr]).trim() === v.trim(),
    });
  }
  if (supplied(args, "important")) {
    const v = args["important"];
    if (typeof v !== "boolean") return "important must be true or false";
    out.push({
      field: "important", attr: "important", send: { important: v }, shown: String(v),
      current: (a) => String(a["important"] === true),
      matches: (a) => (a["important"] === true) === v,
    });
  }
  for (const f of ["emails", "phones"] as const) {
    if (!supplied(args, f)) continue;
    const entries = readEntries(args[f], f);
    if (typeof entries === "string") return entries;
    out.push(planEntries(f, entries));
  }
  if (supplied(args, "contact_type")) {
    if (typeof args["contact_type"] !== "string") return "contact_type must be the name of a contact type";
    const type = await resolveType(client, args["contact_type"]);
    if (typeof type === "string") return type;
    out.push({
      field: "contact_type", attr: "contact-type-name", send: { "contact-type-id": Number(type.id) }, shown: type.name,
      current: (a) => text(a["contact-type-name"]) || null,
      matches: (a) => text(a["contact-type-id"]) === type.id,
    });
  }
  if (supplied(args, "location_id")) {
    const id = posInt(args["location_id"]);
    if (!id) return "location_id must be a positive integer";
    const refused = `location ${id} could not be read, or does not belong to this organisation`;
    let location: RawResource | undefined;
    try {
      const doc = await client.getRaw(`/locations/${id}`);
      if (!rawDocIsRestricted(doc)) location = res(doc);
    } catch { /* refused below */ }
    if (!location || text(location.attributes?.["organization-id"]) !== org) return refused;
    out.push({
      field: "location_id", attr: "location-id", send: { "location-id": Number(id) }, shown: `${text(location.attributes?.["name"])} (id ${id})`,
      current: (a) => (text(a["location-id"]) ? `${text(a["location-name"])} (id ${text(a["location-id"])})` : null),
      matches: (a) => text(a["location-id"]) === id,
    });
  }
  return out;
}

const body = (fields: Planned[]) => ({ data: { type: "contacts", attributes: Object.assign({}, ...fields.map((f) => f.send)) as Attrs } });

const cardChange = (f: Planned, before: string | null) => change(f.attr.replace(/-/g, "_"), before, f.shown, f.field.replace(/_/g, " "));

const differences = (fields: Planned[], a: Attrs): string[] =>
  fields.filter((f) => !f.matches(a, true)).map((f) => `${f.field}: expected ${JSON.stringify(f.shown)} but found ${JSON.stringify(f.current(a))}`);

const unknownKeys = (args: Args, allowed: Set<string>): string | null => {
  const bad = Object.keys(args).filter((k) => !allowed.has(k));
  return bad.length > 0 ? `${bad.join(", ")} cannot be set on a contact with this tool. Nothing was written.` : null;
};

/** Attribute names on the contact that suggest another system owns it. */
const syncSignals = (a: Attrs): string[] =>
  a["sync-disabled"] === true ? [] : [...SYNC_ATTR_FLAGS, "has-sync-data"].filter((k) => !falsey(a[k]));

// -------------------------------------------------------------------- tools ---

export async function createContact(client: WriteClient, args: Args, tokenSecret?: string, now: () => number = Date.now): Promise<ToolResult> {
  const bad = unknownKeys(args, CREATE_KEYS);
  if (bad) return fail(bad);
  const org = posInt(args["organization_id"]);
  if (!org || !supplied(args, "first_name")) return fail("organization_id and first_name are required. Nothing was written.");

  let orgName: string | null = null;
  try {
    const doc = await client.getRaw(`/organizations/${org}`);
    if (!rawDocIsRestricted(doc)) orgName = text(res(doc)?.attributes?.["name"]) || null;
  } catch { /* refused below */ }
  if (orgName === null) return fail(`organisation ${org} could not be read, so nothing can be created in it. Nothing was written.`);

  const fields = await planFields(client, args, org);
  if (typeof fields === "string") return fail(`${fields}. Nothing was written.`);
  const attributes = body(fields).data.attributes;
  const recordName = contactName(attributes);

  const warnings: string[] = [];
  // Preview-only: skipped on confirm to avoid redundant requests.
  if (!isConfirm(args)) try {
    const { visible, hidden } = await readOrgRows(client, org, "contacts");
    const emails = new Set(stored(attributes, "contact-emails").map((e) => text(e["value"]).toLowerCase()));
    const dupes = visible.filter((r) => {
      const a = r.attributes ?? {};
      return contactName(a).toLowerCase() === recordName.toLowerCase()
        || stored(a, "contact-emails").some((e) => emails.has(text(e["value"]).toLowerCase()));
    });
    if (dupes.length > 0) {
      warnings.push(`${dupes.length} contact(s) with the same name or email address already exist in this organisation (ids ${dupes.map((d) => String(d.id)).join(", ")}).`);
    }
    if (hidden > 0) warnings.push("Restricted contacts were not compared for duplicates.");
    if (visible.some((r) => syncSignals(r.attributes ?? {}).length > 0)) {
      warnings.push("Contacts in this organisation appear to be synced from another system (such as Autotask). A contact created here stays in IT Glue only, and may be duplicated if the same person is added there.");
    }
  } catch {
    warnings.push("The duplicate check could not be run.");
  }

  if (fields.some((f) => (f.field === "emails" || f.field === "phones") && f.shown !== "")) warnings.push(IDENTITY_WARNING);

  return runCreate({
    tool: "create_contact", args, entityType: "contact", recordName,
    changes: [change("organization", null, `${orgName} (id ${org})`, "Organisation"), ...fields.map((f) => cardChange(f, null))],
    warnings, fields: { organization_id: org, organization_name: orgName }, tokenSecret, now,
    create: async () => {
      const created = await client.post<{ id?: string | number }>(`/organizations/${org}/relationships/contacts`, body(fields));
      const id = created?.id !== undefined ? String(created.id) : null;
      return {
        id,
        verify: async () => {
          if (!id) return ["IT Glue returned no id for the new contact"];
          const a = res(await client.getRaw(`/contacts/${id}`))?.attributes ?? {};
          return [
            ...(text(a["organization-id"]) === org ? [] : ["the new contact does not report this organisation"]),
            ...differences(fields, a),
          ];
        },
      };
    },
  });
}

/**
 * IT Glue does not move a contact's updated-at when only its emails or phones change (seen 2026-12-27),
 * so updated-at alone would let a confirm overwrite a newer edit. The guard value is a hash of
 * updated-at and everything this tool can write, returned as updated_at.
 */
function contactStamp(a: Attrs): string | null {
  if (!a["updated-at"]) return null;
  const held = ["updated-at", "first-name", "last-name", "title", "notes", "contact-type-id", "location-id", "important", "contact-emails", "contact-phones"].map((k) => a[k] ?? null);
  return `sha256:${createHash("sha256").update(JSON.stringify(held)).digest("hex").slice(0, 32)}`;
}

export async function updateContact(client: WriteClient, args: Args): Promise<ToolResult> {
  const bad = unknownKeys(args, UPDATE_KEYS);
  if (bad) return fail(bad);
  const id = posInt(args["id"]);
  if (!id) return fail("id must be a positive integer. Nothing was written.");
  if (!FIELDS.some((f) => supplied(args, f))) return fail(`provide at least one field to update (${FIELDS.join(", ")}). Nothing was written.`);

  const read = () => client.getRaw(`/contacts/${id}`);
  const doc = await read();
  const attrs = res(doc)?.attributes ?? {};
  if (rawDocIsRestricted(doc)) return fail(`${RESTRICTED_MESSAGE} Nothing was written.`);
  if (typeof attrs["restricted"] !== "boolean") return fail("IT Glue did not say whether this contact is restricted, so it cannot be changed. Nothing was written.");
  const org = posInt(attrs["organization-id"]);
  if (!org) return fail("could not determine which organisation this contact belongs to. Nothing was written.");
  const planned = await planFields(client, args, org);
  if (typeof planned === "string") return fail(`${planned}. Nothing was written.`);

  // Only what differs is sent. Set by plan, which runs before every write.
  let changing = planned;
  return runExisting({
    tool: "update_contact", args, action: "update", entityType: "contact", id,
    fields: { organization: { id: org, name: text(attrs["organization-name"]) || null }, sync_signals: syncSignals(attrs) },
    read: async () => {
      const snap = snapOf(await read());
      return { ...snap, stamp: contactStamp(snap.attrs), name: contactName(snap.attrs) || null };
    },
    plan: (before, warnings) => {
      changing = planned.filter((f) => !f.matches(before.attrs));
      for (const f of changing) {
        if ((f.field === "emails" || f.field === "phones") && f.current(before.attrs) !== null) {
          warnings.push(`The whole ${f.field} list is replaced: any entry not in the new list is removed.`);
        }
      }
      if (changing.some((f) => ["emails", "phones", "contact_type"].includes(f.field))) {
        warnings.push(IDENTITY_WARNING);
      }
      if (syncSignals(before.attrs).length > 0) {
        warnings.push("This contact appears to be synced from another system (such as Autotask). IT Glue refuses changes to synced contacts; if this is refused, change it there instead.");
      }
      return { changes: changing.map((f) => cardChange(f, f.current(before.attrs))), noop: changing.length === 0 };
    },
    write: () => client.patch(`/contacts/${id}`, body(changing)),
    verify: (_before, after) => (after === null ? null : differences(planned, after.attrs)),
  });
}
