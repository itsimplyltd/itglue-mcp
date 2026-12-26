/**
 * create_configuration and create_related_items: preview-first creates.
 *
 *  - create_configuration is behind the same kill switch as update_configuration
 *    (ITGLUE_CONFIG_WRITE_ENABLED). There is deliberately no organisation allow-list.
 *  - create_related_items is a plain guarded write (like create_location). It links
 *    records of the SAME organisation only and refuses restricted or unreadable records.
 *
 * Both use the shared HMAC preview_token flow (runCreate) and re-read to verify.
 */
import { fail, type RawDoc, type RawResource, type ToolResult } from "./flexible-asset-update.js";
import { CONFIG_FIELDS, CONFIG_WRITE_ENV, configWriteEnabled, kebab, same, validate } from "./configuration-update.js";
import { posInt, res, runCreate, type WriteClient } from "./guarded-writes.js";
import { isConfirm } from "./confirm-flag.js";
import { rawDocIsRestricted, RESTRICTED_MESSAGE } from "./restricted.js";
import { change } from "./write-card.js";
import { describeReadFailure } from "./http-error.js";

type Args = Record<string, unknown>;

// ============================================================ CONFIGURATION ===

const CONTROL_KEYS = ["confirm", "preview_token"];
/** ID fields resolved to names in the create_configuration preview, and the path to read each from. */
const ID_LOOKUPS: Record<string, string> = {
  configuration_type_id: "configuration_types",
  configuration_status_id: "configuration_statuses",
  location_id: "locations",
  contact_id: "contacts",
  manufacturer_id: "manufacturers",
  model_id: "models",
  operating_system_id: "operating_systems",
};
const ORG_CHECKED = ["location_id", "contact_id"];
const LINKAGE_PATTERN = /psa|rmm|sync|adapter|integration|autotask|datto|restricted/i;

export async function createConfiguration(
  client: WriteClient,
  args: Args | undefined,
  enabledEnv: string | undefined,
  tokenSecret?: string,
  now: () => number = Date.now
): Promise<ToolResult> {
  if (!configWriteEnabled(enabledEnv)) {
    return fail(`create_configuration is disabled on this server (${CONFIG_WRITE_ENV} is not set to true). Nothing was written.`);
  }
  const a = args ?? {};
  const org = posInt(a["organization_id"]);
  if (!org) return fail("organization_id must be a positive integer");

  const attributes: Args = {};
  for (const [k, v] of Object.entries(a)) {
    if (k === "organization_id" || CONTROL_KEYS.includes(k)) continue;
    if (k === "restricted") return fail('"restricted" cannot be set by this tool. Nothing was written.');
    const kind = CONFIG_FIELDS[k];
    if (!kind) {
      const why = LINKAGE_PATTERN.test(k) ? " Sync and PSA/RMM linkage fields are never set here." : "";
      return fail(`"${k}" is not a field this tool can set.${why} Settable: ${Object.keys(CONFIG_FIELDS).join(", ")}. Nothing was written.`);
    }
    const problem = validate(k, kind, v);
    if (problem) return fail(`${problem}. Nothing was written.`);
    attributes[k] = kind === "id" ? Number(v) : v;
  }
  if (attributes["name"] === undefined) return fail("name is required");
  if (attributes["configuration_type_id"] === undefined) return fail("configuration_type_id is required");

  const warnings: string[] = [];
  const crossOrg: string[] = [];
  const unchecked: string[] = [];
  if (!isConfirm(a)) {
    const name = String(attributes["name"]).trim().toLowerCase();
    try {
      const r = await client.request<Record<string, unknown>>("/configurations", {
        filter: { organizationId: org, name: String(attributes["name"]) },
        page: { size: 50, number: 1 },
      });
      const dupes = r.data.filter((c) => typeof c["name"] === "string" && (c["name"] as string).trim().toLowerCase() === name);
      if (dupes.length > 0) warnings.push(`${dupes.length} configuration(s) named "${String(attributes["name"])}" already exist in this organisation (ids ${dupes.map((d) => String(d["id"])).join(", ")}).`);
    } catch {
      warnings.push("The duplicate-name check could not be run.");
    }
    if (typeof attributes["serial_number"] === "string" && attributes["serial_number"].trim() !== "") {
      const serial = (attributes["serial_number"] as string).trim().toLowerCase();
      try {
        const r = await client.request<Record<string, unknown>>("/configurations", {
          filter: { organizationId: org, serialNumber: attributes["serial_number"] },
          page: { size: 50, number: 1 },
        });
        const dupes = r.data.filter((c) => typeof c["serialNumber"] === "string" && (c["serialNumber"] as string).trim().toLowerCase() === serial);
        if (dupes.length > 0) warnings.push(`${dupes.length} configuration(s) with serial number "${String(attributes["serial_number"])}" already exist in this organisation (ids ${dupes.map((d) => String(d["id"])).join(", ")}).`);
      } catch {
        warnings.push("The duplicate serial-number check could not be run.");
      }
    }
  }

  // Resolve supplied ID fields to names (display only; attributes and the token are untouched).
  const names = new Map<string, string>();
  let orgName: string | null = null;
  await Promise.all([
    (async () => {
      try { const n = res(await client.getRaw(`/organizations/${org}`))?.attributes?.["name"]; if (typeof n === "string") orgName = n; } catch { /* context only */ }
    })(),
    ...Object.entries(ID_LOOKUPS).filter(([k]) => attributes[k] !== undefined).map(async ([k, path]) => {
      const id = String(attributes[k]);
      const strict = ORG_CHECKED.includes(k);
      try {
        const r = res(await client.getRaw(`/${path}/${id}`));
        if (!r) { (strict ? unchecked : warnings).push(`${k} ${id} could not be found.`); return; }
        const n = r.attributes?.["name"];
        if (typeof n === "string") names.set(k, n);
        if (strict) {
          const o = r.attributes?.["organization-id"];
          if (o === undefined || o === null || String(o) === "") unchecked.push(`${k} ${id} reports no organisation, so it cannot be checked.`);
          else if (String(o) !== String(org)) crossOrg.push(k);
        }
      } catch {
        (strict ? unchecked : warnings).push(`${k} ${id} could not be found.`);
      }
    }),
  ]);
  if (unchecked.length > 0) return fail(`${unchecked.join(" ")} Nothing was written.`);
  if (crossOrg.length > 0) {
    return fail(`${crossOrg.map((k) => `${k} ${String(attributes[k])}`).join(", ")} belongs to a different organisation from organization_id ${org}. Nothing was written.`);
  }
  const changes = [
    ...(orgName !== null ? [change("organization", null, `${orgName} (${org})`, "organization")] : []),
    ...Object.entries(attributes).map(([k, v]) => {
      const n = names.get(k);
      return n !== undefined ? change(k, null, `${n} (${String(v)})`, k.replace(/_id$/, "").replace(/_/g, " ")) : change(k, null, v);
    }),
  ];
  return runCreate({
    tool: "create_configuration", args: a, entityType: "configuration", recordName: String(attributes["name"]), changes, warnings,
    fields: { organization_id: org, attributes }, tokenSecret, now,
    create: async () => {
      const created = await client.post<{ id?: string | number }>(`/organizations/${org}/relationships/configurations`, {
        data: { type: "configurations", attributes },
      });
      const id = created?.id !== undefined ? String(created.id) : null;
      return {
        id,
        fields: { configuration: created },
        verify: async () => {
          if (!id) return ["IT Glue returned no id for the new configuration"];
          const r = res(await client.getRaw(`/configurations/${id}`));
          return Object.keys(attributes)
            .filter((k) => !same(r?.attributes?.[kebab(k)], attributes[k]))
            .map((k) => `${k}: expected ${JSON.stringify(attributes[k])} but found ${JSON.stringify(r?.attributes?.[kebab(k)] ?? null)}`);
        },
      };
    },
  });
}

// ============================================================ RELATED ITEMS ===

/** Tool-facing type (also the URL path segment) to IT Glue's own destination_type string. */
export const RELATED_ITEM_TYPES: Record<string, string> = {
  configurations: "Configuration",
  documents: "Document",
  flexible_assets: "Flexible Asset",
  passwords: "Password",
  contacts: "Contact",
  locations: "Location",
  domains: "Domain",
};
export const RELATED_ITEM_TYPE_KEYS = Object.keys(RELATED_ITEM_TYPES);
export const MAX_RELATED_ITEMS = 25;

/** Case, separator and plural tolerant: "Flexible Asset", "flexible_assets" and "FlexibleAssets" all match. */
const normType = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "").replace(/s$/, "");

interface Endpoint {
  type: string; // tool-facing plural key
  id: string;
  name: string | null;
  username: string | null;
  org: string;
  doc: RawDoc;
}

/** IT Glue includes a password value on GET by default; always ask it not to. */
function readParams(type: string, withRelated: boolean): Record<string, unknown> {
  return { ...(withRelated ? { include: "related_items" } : {}), ...(type === "passwords" ? { show_password: false } : {}) };
}

/** Drops any password or OTP secret attribute so nothing secret is held or returned, even if IT Glue ignores the flag. */
function stripSecrets(doc: RawDoc): void {
  for (const r of [...(Array.isArray(doc.data) ? doc.data : [doc.data]), ...(doc.included ?? [])]) {
    if (!r?.attributes) continue;
    for (const k of Object.keys(r.attributes)) if (/^(password|otp)([-_]|$)/i.test(k) && !/updated|changed/i.test(k)) delete r.attributes[k];
  }
}

/** Reads one record; refuses (returns a string) when unreadable, restricted or without an organisation. Never asks for password values. */
export async function readEndpoint(client: Pick<WriteClient, "getRaw">, type: string, id: string, withRelated: boolean): Promise<Endpoint | string> {
  const label = `${RELATED_ITEM_TYPES[type]} ${id}`;
  let doc: RawDoc;
  try {
    doc = await client.getRaw(`/${type}/${id}`, readParams(type, withRelated));
  } catch {
    return `${label} could not be read, so it cannot be checked for restrictions or organisation.`;
  }
  if (type === "passwords") stripSecrets(doc);
  if (rawDocIsRestricted(doc)) return `${label} is restricted. ${RESTRICTED_MESSAGE}`;
  const r = res(doc);
  if (!r) return `${label} could not be read.`;
  const org = r.attributes?.["organization-id"];
  if (org === undefined || org === null || String(org) === "") return `${label} reports no organisation, so it cannot be checked.`;
  const name = r.attributes?.["name"];
  const username = type === "passwords" ? r.attributes?.["username"] : undefined;
  return {
    type, id, org: String(org), doc,
    name: typeof name === "string" ? name : null,
    username: typeof username === "string" ? username : null,
  };
}

function describe(e: Endpoint): string {
  const base = `${RELATED_ITEM_TYPES[e.type]} "${e.name ?? "(unnamed)"}" (id ${e.id})`;
  return e.type === "passwords" ? `${base}, username: ${e.username ?? "(none)"}` : base;
}

/** Reads a link's destination from kebab-case attributes, or camelCase if the client already deserialised them. */
function linkKeyOf(a: Record<string, unknown>): string | null {
  const dt = a["destination-type"] ?? a["destinationType"] ?? a["resource-type-name"] ?? a["resourceTypeName"] ?? a["resource-type"] ?? a["resourceType"];
  const di = a["destination-id"] ?? a["destinationId"] ?? a["resource-id"] ?? a["resourceId"];
  return dt !== undefined && dt !== null && di !== undefined && di !== null ? `${normType(dt)}:${String(di)}` : null;
}

const RELATED_TYPE = /related[-_]?items?/i;

/**
 * Existing links on the source, as `normalisedType:id` keys. Reads related-items entries from
 * `included`, from `data` (the relationships endpoint), and resolves relationship ids against `included`.
 */
function existingLinks(doc: RawDoc): Set<string> {
  const out = new Set<string>();
  const add = (r: { attributes?: Record<string, unknown> } | undefined) => {
    const k = r ? linkKeyOf(r.attributes ?? {}) : null;
    if (k) out.add(k);
  };
  const byId = new Map<string, RawResource>();
  for (const inc of doc.included ?? []) {
    if (RELATED_TYPE.test(inc.type ?? "")) { add(inc); byId.set(String(inc.id), inc); }
  }
  for (const r of Array.isArray(doc.data) ? doc.data : [doc.data]) {
    if (!r) continue;
    if (RELATED_TYPE.test(r.type ?? "")) add(r);
    for (const [name, rel] of Object.entries(r.relationships ?? {})) {
      if (!RELATED_TYPE.test(name)) continue;
      const d = rel?.data;
      for (const e of Array.isArray(d) ? d : d ? [d] : []) {
        const ent = e as { id?: unknown; attributes?: Record<string, unknown> };
        add(ent);
        if (ent.id !== undefined) add(byId.get(String(ent.id)));
      }
    }
  }
  return out;
}

/**
 * Lists the source's links: the include first, then the relationships endpoint if a requested link is missing.
 * `failures` collects, per failed read, only the HTTP status and error titles (never a body or detail).
 * Returns null when nothing could be listed.
 */
async function listLinks(client: WriteClient, rtype: string, rid: string | number, wanted: string[], failures: string[] = []): Promise<Set<string> | null> {
  const out = new Set<string>();
  const take = (doc: RawDoc) => {
    if (rtype === "passwords") stripSecrets(doc);
    for (const k of existingLinks(doc)) out.add(k);
  };
  try { take(await client.getRaw(`/${rtype}/${rid}`, readParams(rtype, true))); } catch (e) { failures.push(`show: ${describeReadFailure(e)}`); }
  if (wanted.every((k) => out.has(k))) return out;
  try {
    take(await client.getRaw(`/${rtype}/${rid}/relationships/related_items`, { "page[size]": 1000, ...(rtype === "passwords" ? { show_password: false } : {}) }));
  } catch (e) { failures.push(`relationships endpoint: ${describeReadFailure(e)}`); }
  return out.size > 0 ? out : null;
}

const linkKey = (type: string, id: string) => `${normType(RELATED_ITEM_TYPES[type])}:${id}`;

interface Item { type: string; id: string; notes: string | null }

export async function createRelatedItems(client: WriteClient, args: Args | undefined, tokenSecret?: string, now: () => number = Date.now): Promise<ToolResult> {
  const a = args ?? {};
  const rtype = String(a["resource_type"] ?? "");
  if (!(rtype in RELATED_ITEM_TYPES)) return fail(`resource_type must be one of ${RELATED_ITEM_TYPE_KEYS.join(", ")}`);
  const rid = posInt(a["resource_id"]);
  if (!rid) return fail("resource_id must be a positive integer");
  const rawItems = a["items"];
  if (!Array.isArray(rawItems) || rawItems.length < 1 || rawItems.length > MAX_RELATED_ITEMS) {
    return fail(`items must be an array of 1 to ${MAX_RELATED_ITEMS} entries`);
  }
  const items: Item[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of rawItems.entries()) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail(`items[${i}] must be an object`);
    const it = raw as Args;
    const t = String(it["destination_type"] ?? "");
    if (!(t in RELATED_ITEM_TYPES)) return fail(`items[${i}].destination_type must be one of ${RELATED_ITEM_TYPE_KEYS.join(", ")}`);
    const id = posInt(it["destination_id"]);
    if (!id) return fail(`items[${i}].destination_id must be a positive integer`);
    const notes = it["notes"];
    if (notes !== undefined && notes !== null && typeof notes !== "string") return fail(`items[${i}].notes must be a string`);
    if (t === rtype && id === rid) return fail(`items[${i}] links the record to itself`);
    const k = `${t}:${id}`;
    if (seen.has(k)) return fail(`items[${i}] duplicates an earlier item (${k})`);
    seen.add(k);
    items.push({ type: t, id, notes: typeof notes === "string" && notes !== "" ? notes : null });
  }

  // Every check below fails closed and runs before any write (also on confirm).
  const source = await readEndpoint(client, rtype, rid, true);
  if (typeof source === "string") return fail(`${source} Nothing was written.`);
  const dests = new Map<string, Endpoint | string>();
  await Promise.all(items.map(async (it) => { dests.set(`${it.type}:${it.id}`, await readEndpoint(client, it.type, it.id, false)); }));
  for (const it of items) {
    const d = dests.get(`${it.type}:${it.id}`) as Endpoint | string;
    if (typeof d === "string") return fail(`${d} Nothing was written.`);
    if (d.org !== source.org) return fail(`${RELATED_ITEM_TYPES[it.type]} ${it.id} belongs to a different organisation from the source; cross-organisation links are refused. Nothing was written.`);
  }

  const existing = existingLinks(source.doc);
  const warnings: string[] = [];
  const changes = items.map((it, i) => {
    const d = dests.get(`${it.type}:${it.id}`) as Endpoint;
    if (existing.has(linkKey(it.type, it.id))) warnings.push(`items[${i}] already exists: ${describe(source)} is already linked to ${describe(d)}.`);
    return change(`link_${i + 1}`, null, `${source.name ?? `${RELATED_ITEM_TYPES[rtype]} ${rid}`} → ${describe(d)}${it.notes ? ` | notes: ${it.notes}` : ""}`, `Link ${i + 1}`);
  });

  return runCreate({
    tool: "create_related_items", args: a, entityType: "related items", recordName: source.name ?? `${RELATED_ITEM_TYPES[rtype]} ${rid}`,
    changes, warnings,
    fields: { resource_type: rtype, resource_id: rid, link_count: items.length }, tokenSecret, now,
    create: async () => {
      const body = {
        data: items.map((it) => ({
          type: "related_items",
          attributes: {
            destination_id: it.id,
            destination_type: RELATED_ITEM_TYPES[it.type],
            ...(it.notes !== null ? { notes: it.notes } : {}),
          },
        })),
      };
      const path = `/${rtype}/${rid}/relationships/related_items`;
      // Read ALL created records: post() collapses an array response to its first element.
      const created = client.postAll
        ? await client.postAll<Record<string, unknown>>(path, body)
        : [await client.post<Record<string, unknown>>(path, body)];
      const records = created.filter((c) => c && typeof c === "object");
      const posted = new Set<string>();
      for (const c of records) { const k = linkKeyOf(c); if (k) posted.add(k); }
      const first = records[0]?.["id"];
      return {
        id: first !== undefined ? String(first) : null,
        fields: { related_items: records, related_item: records[0] },
        verify: async () => {
          const diffs: string[] = [];
          const failures: string[] = [];
          const after = await listLinks(client, rtype, rid, items.map((it) => linkKey(it.type, it.id)), failures);
          if (after === null) {
            diffs.push(`UNVERIFIED: the source's related items could not be listed on re-read, so the links could not be confirmed${failures.length ? ` (${failures.join("; ")})` : ""}`);
          } else {
            for (const it of items) if (!after.has(linkKey(it.type, it.id))) diffs.push(`link to ${RELATED_ITEM_TYPES[it.type]} ${it.id} not found on the source after the write${failures.length ? ` (${failures.join("; ")})` : ""}`);
          }
          // Extra cross-check only: the create response must also list every requested link.
          for (const it of items) if (!posted.has(linkKey(it.type, it.id))) diffs.push(`link to ${RELATED_ITEM_TYPES[it.type]} ${it.id} was not in IT Glue's create response`);
          return diffs;
        },
      };
    },
  });
}
