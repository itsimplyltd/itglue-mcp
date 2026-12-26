/**
 * update_asset_links: link or unlink EXISTING records on one Tag field of a flexible asset
 * (MCP-Gateway#204). It never creates a record.
 *
 * ITGLUE_FA_LINK_FIELDS = "<type id>:<field name-key>|<field name-key>;<type id>:<field name-key>"
 * names the fields that may be changed, per asset type. Unset, empty or malformed refuses every call.
 *
 * The field DEFINITION's tag-type decides what kind of record may be linked. Every added record is
 * read by id and checked before its id is sent.
 */
import { readEndpoint } from "./create-config-and-links.js";
import {
  fail, idOf, isPlainObject, updateFlexibleAsset,
  type RawClient, type TagPlan, type TagPlanContext, type ToolResult,
} from "./flexible-asset-update.js";

export const LINK_FIELDS_ENV = "ITGLUE_FA_LINK_FIELDS";

const MAX_IDS = 50;
const READ_BATCH = 5;
const ENTRY = /^([1-9]\d*):([a-z0-9-]+(?:\|[a-z0-9-]+)*)$/;

/** Supported kinds of linked record, and the normalised tag-type values accepted for each. */
const KINDS = [
  { path: "configurations", label: "Configuration", tagTypes: ["configurations", "configuration", "configurationitems"] },
  { path: "locations", label: "Location", tagTypes: ["locations", "location"] },
  { path: "passwords", label: "Password", tagTypes: ["passwords", "password"] },
];

export const kindOf = (tagType: unknown) => {
  if (typeof tagType !== "string") return undefined;
  const n = tagType.toLowerCase().replace(/[^a-z]/g, "");
  return KINDS.find((k) => k.tagTypes.includes(n));
};

/** Type id to the fields that may be changed; null when any entry cannot be read. */
export function parseLinkFields(setting: string | undefined): Map<string, string[]> | null {
  const out = new Map<string, string[]>();
  for (const entry of (setting ?? "").split(";").map((s) => s.trim()).filter(Boolean)) {
    const m = ENTRY.exec(entry);
    if (!m || out.has(m[1])) return null;
    out.set(m[1], m[2].split("|"));
  }
  return out;
}

/** Deduplicated record ids, or why the list is refused. */
export function readIds(v: unknown, label: string): string[] | string {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return `${label} must be a list of record ids`;
  if (v.length > MAX_IDS) return `${label} takes at most ${MAX_IDS} ids`;
  const out = new Set<string>();
  for (const x of v) {
    const s = typeof x === "number" || typeof x === "string" ? String(x) : "";
    if (!/^[1-9]\d*$/.test(s) || !Number.isSafeInteger(Number(s))) return `${label} must hold positive integer record ids only`;
    out.add(s);
  }
  return [...out];
}

type LinkKind = (typeof KINDS)[number];

interface Linked {
  id: string | number;
  label: string;
}

const attrsOf = (r: Awaited<ReturnType<typeof readEndpoint>>): Record<string, unknown> =>
  typeof r === "string" ? {} : (Array.isArray(r.doc.data) ? r.doc.data[0] : r.doc.data)?.attributes ?? {};

/** Only id, name and (for passwords) username are ever shown. */
function labelOf(path: string, id: string | number, name: unknown, username: unknown, status?: unknown): string {
  const parts = [`id ${id}`];
  if (typeof status === "string" && status !== "") parts.push(status);
  if (path === "passwords" && typeof username === "string" && username !== "") parts.push(`username ${username}`);
  return `${typeof name === "string" && name !== "" ? name : "(unnamed)"} (${parts.join(", ")})`;
}

/**
 * The only way an id gets to be linked: every record is read by id and checked. Shared by
 * update_asset_links and create_flexible_asset.
 */
export async function checkLinkTargets(
  client: Pick<RawClient, "getRaw">,
  kind: LinkKind,
  ids: string[],
  organizationId: string
): Promise<{ records: { id: number; label: string }[]; warnings: string[] } | ToolResult> {
  const reads: Awaited<ReturnType<typeof readEndpoint>>[] = [];
  for (let i = 0; i < ids.length; i += READ_BATCH) {
    reads.push(...await Promise.all(ids.slice(i, i + READ_BATCH).map((id) => readEndpoint(client, kind.path, id, false))));
  }
  // One wording for unreadable, restricted and other-organisation, so the tool cannot be used to probe.
  // A personal password belongs to one user, so it is refused with the same wording.
  const bad = reads.findIndex((r) =>
    typeof r === "string" || r.org !== organizationId || (kind.path === "passwords" && attrsOf(r)["personal"] === true));
  if (bad >= 0) {
    return fail(`${kind.label} ${ids[bad]} cannot be linked: it could not be read, or is not available to this record. Nothing was written.`);
  }

  const records: { id: number; label: string }[] = [];
  const warnings: string[] = [];
  for (const r of reads) {
    if (typeof r === "string") continue; // refused above
    const attrs = attrsOf(r);
    const status = kind.path === "configurations" ? attrs["configuration-status-name"] : undefined;
    const label = labelOf(kind.path, r.id, r.name, r.username, status);
    if (attrs["archived"] === true) return fail(`${kind.label} ${label} is archived, so it cannot be linked. Nothing was written.`);
    if (typeof status === "string" && status !== "" && status.trim().toLowerCase() !== "active") {
      warnings.push(`${label} has status "${status}", not Active.`);
    }
    const attachedTo = attrs["resource-id"];
    if (kind.path === "passwords" && attachedTo !== undefined && attachedTo !== null && attachedTo !== "") {
      const other = attrs["cached-resource-name"];
      warnings.push(`${label} is attached to ${typeof other === "string" && other !== "" ? `another record: "${other}"` : "another record"}.`);
    }
    records.push({ id: Number(r.id), label });
  }
  return { records, warnings };
}

export async function updateAssetLinks(
  client: RawClient,
  args: Record<string, unknown> | undefined,
  writableTypeIdsEnv: string | undefined,
  linkFieldsEnv: string | undefined,
  passwordPassthroughTypeIdsEnv?: string
): Promise<ToolResult> {
  const name = args?.["field"];
  if (typeof name !== "string" || !/^[a-z0-9-]+$/.test(name)) return fail("field must be the field's kebab-case name_key. Nothing was written.");
  const add = readIds(args?.["add"], "add");
  if (typeof add === "string") return fail(`${add}. Nothing was written.`);
  const remove = readIds(args?.["remove"], "remove");
  if (typeof remove === "string") return fail(`${remove}. Nothing was written.`);
  if (add.length + remove.length === 0) return fail("give at least one record id in add or remove. Nothing was written.");
  const both = add.filter((i) => remove.includes(i));
  if (both.length > 0) return fail(`id ${both.join(", ")} is in both add and remove. Nothing was written.`);

  const linkFields = parseLinkFields(linkFieldsEnv);
  if (linkFields === null) return fail(`${LINK_FIELDS_ENV} on this server is malformed, so update_asset_links refuses every call until it is fixed. Nothing was written.`);
  // A type must be on BOTH lists: writable at all, and opened for links.
  const types = (writableTypeIdsEnv ?? "").split(",").map((s) => s.trim()).filter((t) => linkFields.has(t));
  if (types.length === 0) return fail(`update_asset_links is not enabled on this server (${LINK_FIELDS_ENV}). Nothing was written.`);

  const planTag = async (ctx: TagPlanContext): Promise<TagPlan | ToolResult> => {
    const allowed = linkFields.get(ctx.typeId) ?? [];
    if (!allowed.includes(name)) return fail(`"${name}" is not a field this tool may change on this asset type (${LINK_FIELDS_ENV}: ${allowed.join(", ")}). Nothing was written.`);
    const field = ctx.fields.find((f) => f.nameKey === name);
    if (!field) return fail(`"${name}" is not a field of this asset type. Nothing was written.`);
    if (field.kind !== "Tag") return fail(`"${name}" is a ${field.kind} field, not a Tag field. Nothing was written.`);
    const kind = kindOf(field.tagType);
    if (!kind) {
      return fail(`"${name}" has ${field.tagType ? `tag-type "${field.tagType}"` : "no tag-type"}, which this tool does not support (Configurations, Locations or Passwords only). Nothing was written.`);
    }

    const cur = ctx.traits[name];
    if (isPlainObject(cur) && "type" in cur && kindOf(cur["type"]) !== kind) {
      return fail(`"${name}" holds a value of a different type (${String(cur["type"])}) from its field definition (${String(field.tagType)}). Nothing was written.`);
    }
    if (ctx.organizationId === null) return fail("could not determine which organisation this record belongs to. Nothing was written.");

    const values: unknown[] = isPlainObject(cur) && Array.isArray(cur["values"]) ? (cur["values"] as unknown[])
      : Array.isArray(cur) ? cur : cur === null || cur === undefined ? [] : [cur];
    const linked: Linked[] = [];
    for (const v of values) {
      const id = idOf(v);
      if (id === null) return fail(`"${name}" holds a value that cannot be read as a record id. Nothing was written.`);
      const o = isPlainObject(v) ? v : {};
      linked.push({ id, label: labelOf(kind.path, id, o["name"], o["username"]) });
    }
    const isLinked = (id: string) => linked.some((l) => String(l.id) === id);

    const warnings: string[] = [];
    const wanted = add.filter((id) => {
      if (!isLinked(id)) return true;
      warnings.push(`id ${id} is already on this record.`);
      return false;
    });
    for (const id of remove) if (!isLinked(id)) warnings.push(`id ${id} is not on this record.`);

    const checked = await checkLinkTargets(client, kind, wanted, ctx.organizationId);
    if ("content" in checked) return checked;
    const added = checked.records;
    warnings.push(...checked.warnings);

    const kept = linked.filter((l) => !remove.includes(String(l.id)));
    const after = [...kept, ...added];
    const removing = kept.length < linked.length;
    if (after.length === 0 && removing) {
      if (field.required) {
        return fail(`"${name}"${field.label ? ` (${field.label})` : ""} is a required field and this would remove its last link, which IT Glue refuses to save. Add a replacement in the same call. Nothing was written.`);
      }
      warnings.push(`"${name}" will be empty after this change.`);
    }
    return {
      key: name,
      ids: after.map((l) => l.id),
      before: linked.map((l) => l.label),
      after: after.map((l) => l.label),
      warnings,
      confirmArgs: { field: name, ...(add.length > 0 ? { add } : {}), ...(remove.length > 0 ? { remove } : {}) },
      noop: added.length === 0 && !removing,
    };
  };

  return updateFlexibleAsset(client, args, types.join(","), passwordPassthroughTypeIdsEnv, planTag);
}
