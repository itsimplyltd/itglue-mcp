/**
 * update_asset_links: link or unlink EXISTING records on one Tag field of a flexible asset
 * (MCP-Gateway#204). It never creates a record.
 *
 * Which fields may be linked is decided by linkDecision, the one place that says so, from the live
 * field definitions and these settings:
 *  - ITGLUE_FA_LINK_KINDS = "configurations,locations,contacts": the kinds of record that may be linked, on
 *    every writable type. Unset or empty: no links at all.
 *  - ITGLUE_FA_LINK_BLOCK = "<type id>;<type id>:<field id>|<field id>": types and fields never linked.
 *  - ITGLUE_FA_LINK_PASSWORD_FIELDS = "<type id>:<field id>|<field id>": the only Passwords fields
 *    that may be linked. The block list wins over it.
 * Fields are named by IT Glue's numeric id, not name-key, so a rename cannot unblock one. A setting
 * that cannot be read refuses every link rather than quietly not applying.
 *
 * Every added record is read by id and checked before its id is sent.
 */
import { BLOCKED_VALUES_ENV, blockedValueProblem } from "./blocked-values.js";
import { contactName } from "./contacts.js";
import { readEndpoint } from "./create-config-and-links.js";
import {
  fail, idOf, isPlainObject, isWritableType, updateFlexibleAsset,
  type FieldDef, type RawClient, type TagPlan, type TagPlanContext, type ToolResult,
} from "./flexible-asset-update.js";
import { rawDocIsRestricted } from "./restricted.js";

export const LINK_KINDS_ENV = "ITGLUE_FA_LINK_KINDS";
export const LINK_BLOCK_ENV = "ITGLUE_FA_LINK_BLOCK";
export const LINK_PASSWORD_FIELDS_ENV = "ITGLUE_FA_LINK_PASSWORD_FIELDS";

const MAX_IDS = 50;
const READ_BATCH = 5;
const NAME_KEY = /^[a-z0-9-]+$/;
const TYPE_ENTRY = /^([1-9]\d*)(?::([1-9]\d*(?:\|[1-9]\d*)*))?$/;
const SEE_FIELDS = "Use get_flexible_asset_type_fields to see the type's current fields";

/** Supported kinds of linked record, and the normalised tag-type values accepted for each. */
const KINDS = [
  { path: "configurations", label: "Configuration", plural: "Configurations", tagTypes: ["configurations", "configuration", "configurationitems"] },
  { path: "locations", label: "Location", plural: "Locations", tagTypes: ["locations", "location"] },
  { path: "passwords", label: "Password", plural: "Passwords", tagTypes: ["passwords", "password"] },
  { path: "contacts", label: "Contact", plural: "Contacts", tagTypes: ["contacts", "contact"] },
];

/** The kinds ITGLUE_FA_LINK_KINDS may name. Passwords are opened field by field only. */
const SETTABLE_KINDS = ["configurations", "locations", "contacts"];

type LinkKind = (typeof KINDS)[number];

/** A tag-type in lower-case letters only; "" when it carries anything else, such as "FlexibleAssetType: 5". */
const normTagType = (tagType: unknown): string =>
  typeof tagType === "string" && /^[a-z _-]+$/i.test(tagType) ? tagType.toLowerCase().replace(/[^a-z]/g, "") : "";

export const kindOf = (tagType: unknown): LinkKind | undefined => {
  const n = normTagType(tagType);
  return KINDS.find((k) => k.tagTypes.includes(n));
};

/** The raw settings that decide which fields may be linked. */
export interface LinkSettings {
  writableTypeIds?: string | undefined;
  kinds?: string | undefined;
  block?: string | undefined;
  passwordFields?: string | undefined;
  blockedValues?: string | undefined;
}

export const linkSettingsFrom = (env: Record<string, string | undefined>): LinkSettings => ({
  writableTypeIds: env["ITGLUE_FA_WRITABLE_TYPE_IDS"],
  kinds: env[LINK_KINDS_ENV],
  block: env[LINK_BLOCK_ENV],
  passwordFields: env[LINK_PASSWORD_FIELDS_ENV],
  blockedValues: env[BLOCKED_VALUES_ENV],
});

/** Type id to field ids ("all" for a whole-type entry); null when any entry cannot be read. */
export function parseTypeFieldIds(setting: string | undefined, allowWholeType: boolean): Map<string, string[] | "all"> | null {
  const out = new Map<string, string[] | "all">();
  for (const entry of (setting ?? "").split(";").map((s) => s.trim()).filter(Boolean)) {
    const m = TYPE_ENTRY.exec(entry);
    if (!m || out.has(m[1]) || (m[2] === undefined && !allowWholeType)) return null;
    out.set(m[1], m[2] === undefined ? "all" : m[2].split("|"));
  }
  return out;
}

interface LinkPolicy {
  kinds: string[];
  block: Map<string, string[] | "all">;
  passwordFields: Map<string, string[] | "all">;
}

function readPolicy(settings: LinkSettings): LinkPolicy | string {
  const malformed = (env: string, expected: string) =>
    `${env} on this server is malformed (${expected}), so no links can be set or changed until it is fixed`;
  const kinds = (settings.kinds ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!kinds.every((k) => SETTABLE_KINDS.includes(k))) return malformed(LINK_KINDS_ENV, `it may name only ${SETTABLE_KINDS.join(", ")}`);
  const block = parseTypeFieldIds(settings.block, true);
  if (block === null) return malformed(LINK_BLOCK_ENV, "expected <type id> or <type id>:<field id>|<field id> entries separated by \";\", each type once");
  const passwordFields = parseTypeFieldIds(settings.passwordFields, false);
  if (passwordFields === null) return malformed(LINK_PASSWORD_FIELDS_ENV, "expected <type id>:<field id>|<field id> entries separated by \";\", each type once");
  if (kinds.length === 0) return `links are not enabled on this server (${LINK_KINDS_ENV})`;
  return { kinds, block, passwordFields };
}

/** Why no link can be set or changed on any type, or null. Needs no request to IT Glue. */
export function linkSettingsProblem(settings: LinkSettings): string | null {
  const policy = readPolicy(settings);
  return typeof policy === "string" ? policy : null;
}

export type LinkDecision = { ok: true; field: FieldDef; kind: LinkKind } | { ok: false; reason: string };

/**
 * May this field be linked? The ONE decision used by update_asset_links, by create_flexible_asset's
 * `links`, and by get_flexible_asset_type_fields' `linkable`.
 */
export function linkDecision(settings: LinkSettings, typeId: string, fields: FieldDef[], name: string): LinkDecision {
  const no = (reason: string): LinkDecision => ({ ok: false, reason });

  // The whole type.
  if (!isWritableType(settings.writableTypeIds, typeId)) return no(`flexible asset type ${typeId} is not enabled for writes (ITGLUE_FA_WRITABLE_TYPE_IDS)`);
  const policy = readPolicy(settings);
  if (typeof policy === "string") return no(policy);
  const valuesProblem = blockedValueProblem(settings.blockedValues, typeId, fields.map((f) => f.nameKey), {});
  if (valuesProblem) return no(valuesProblem);
  const blocked = policy.block.get(typeId);
  if (blocked === "all") return no(`links on asset type ${typeId} are turned off on this server (${LINK_BLOCK_ENV})`);
  const unknownId = (blocked ?? []).find((id) => !fields.some((f) => f.id === id));
  if (unknownId) return no(`${LINK_BLOCK_ENV} on this server names an unknown field (id ${unknownId}) for asset type ${typeId}, so no links can be set or changed on this type until it is fixed`);
  const passwordIds = policy.passwordFields.get(typeId);
  const isPasswordTag = (f: FieldDef) => f.kind === "Tag" && kindOf(f.tagType)?.path === "passwords";
  const badId = (Array.isArray(passwordIds) ? passwordIds : []).find((id) => {
    const named = fields.filter((f) => f.id === id);
    return named.length === 0 || !named.every(isPasswordTag);
  });
  if (badId) return no(`${LINK_PASSWORD_FIELDS_ENV} on this server names field id ${badId}, which is not a Passwords Tag field of asset type ${typeId}, so no links can be set or changed on this type until it is fixed`);

  // The field.
  const found = NAME_KEY.test(name) ? fields.filter((f) => f.nameKey === name) : [];
  if (found.length !== 1) {
    return no(`"${name}" is ${found.length === 0 ? "not a field" : "the name of more than one field"} of this asset type. ${SEE_FIELDS}`);
  }
  const field = found[0];
  if (field.kind !== "Tag") return no(`"${name}" is a ${field.kind} field, not a Tag field`);
  const kind = kindOf(field.tagType);
  if (!kind) {
    if (normTagType(field.tagType) === "domains") return no(`"${name}" links to Domains, which are set by name with create_flexible_asset's domains or changed with update_asset_domains`);
    return no(`"${name}" has ${field.tagType ? `tag-type "${field.tagType}"` : "no tag-type"}, which this tool does not support (Configurations, Locations, Contacts or Passwords only)`);
  }
  if (field.id === null && (blocked || passwordIds)) {
    return no(`IT Glue reported no readable id for "${name}", so it cannot be checked against ${blocked ? LINK_BLOCK_ENV : LINK_PASSWORD_FIELDS_ENV}`);
  }
  if (field.id !== null && blocked?.includes(field.id)) return no(`"${name}" is blocked from linking on this server (${LINK_BLOCK_ENV})`);
  if (kind.path === "passwords") {
    if (field.id === null || !passwordIds?.includes(field.id)) return no(`"${name}" links to Passwords and is not opened for linking on this server (${LINK_PASSWORD_FIELDS_ENV})`);
  } else if (!policy.kinds.includes(kind.path)) {
    return no(`"${name}" links to ${kind.plural}, which are not enabled for linking on this server (${LINK_KINDS_ENV})`);
  }
  return { ok: true, field, kind };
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

const CONFIGURATION_TYPE = "configuration-type-name";

interface Linked {
  id: string | number;
  label: string;
}

const attrsOf = (r: Awaited<ReturnType<typeof readEndpoint>>): Record<string, unknown> =>
  typeof r === "string" ? {} : (Array.isArray(r.doc.data) ? r.doc.data[0] : r.doc.data)?.attributes ?? {};

/**
 * Only id, name, configuration type and status, and (for passwords) username are ever shown.
 * `configurationType` undefined means it was not looked at, so nothing is said about it.
 */
function labelOf(path: string, id: string | number, name: unknown, username: unknown, configurationType?: unknown, status?: unknown): string {
  const parts = [`id ${id}`];
  if (path === "configurations" && configurationType !== undefined) {
    parts.push(typeof configurationType === "string" && configurationType.trim() !== "" ? configurationType : "type not recorded");
  }
  if (typeof status === "string" && status !== "") parts.push(status);
  if (path === "passwords" && typeof username === "string" && username !== "") parts.push(`username ${username}`);
  return `${typeof name === "string" && name !== "" ? name : "(unnamed)"} (${parts.join(", ")})`;
}

/**
 * The label of a contact already on the field. The value IT Glue embeds in the record has no full
 * name and no restricted flag, so the contact is read by id and only a contact known to be
 * unrestricted is named. This is for display: no outcome stops the link being kept or removed.
 */
async function linkedContactLabel(client: Pick<RawClient, "getRaw">, id: string | number): Promise<string> {
  const unread = `contact that could not be read (id ${id})`;
  if (!/^[1-9]\d*$/.test(String(id))) return unread;
  let doc: Awaited<ReturnType<RawClient["getRaw"]>>;
  try {
    doc = await client.getRaw(`/contacts/${id}`);
  } catch {
    return unread;
  }
  if (rawDocIsRestricted(doc)) return `restricted contact (id ${id})`;
  const attrs = (Array.isArray(doc.data) ? doc.data[0] : doc.data)?.attributes;
  if (typeof attrs?.["restricted"] !== "boolean") return unread;
  return labelOf("contacts", id, contactName(attrs), undefined);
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
    const label = labelOf(kind.path, r.id, kind.path === "contacts" ? contactName(attrs) : r.name, r.username, attrs[CONFIGURATION_TYPE] ?? null, status);
    // IT Glue does not document a restricted flag on contacts, so one that reports none is refused
    // rather than taken to be unrestricted.
    if (kind.path === "contacts" && typeof attrs["restricted"] !== "boolean") {
      return fail(`${kind.label} ${label} cannot be linked: IT Glue did not say whether it is restricted. Nothing was written.`);
    }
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
  settings: LinkSettings,
  passwordPassthroughTypeIdsEnv?: string
): Promise<ToolResult> {
  const name = args?.["field"];
  if (typeof name !== "string" || !NAME_KEY.test(name)) return fail("field must be the field's kebab-case name_key. Nothing was written.");
  const add = readIds(args?.["add"], "add");
  if (typeof add === "string") return fail(`${add}. Nothing was written.`);
  const remove = readIds(args?.["remove"], "remove");
  if (typeof remove === "string") return fail(`${remove}. Nothing was written.`);
  if (add.length + remove.length === 0) return fail("give at least one record id in add or remove. Nothing was written.");
  const both = add.filter((i) => remove.includes(i));
  if (both.length > 0) return fail(`id ${both.join(", ")} is in both add and remove. Nothing was written.`);

  const problem = linkSettingsProblem(settings);
  if (problem) return fail(`${problem}. Nothing was written.`);

  const planTag = async (ctx: TagPlanContext): Promise<TagPlan | ToolResult> => {
    const decision = linkDecision(settings, ctx.typeId, ctx.fields, name);
    if (!decision.ok) return fail(`${decision.reason}. Nothing was written.`);
    const { field, kind } = decision;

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
      linked.push({ id, label: labelOf(kind.path, id, o["name"], o["username"], o[CONFIGURATION_TYPE]) });
    }
    if (kind.path === "contacts") {
      for (let i = 0; i < linked.length; i += READ_BATCH) {
        await Promise.all(linked.slice(i, i + READ_BATCH).map(async (l) => { l.label = await linkedContactLabel(client, l.id); }));
      }
    }
    // The value embedded in the record has no status, so a configuration being removed is read for it.
    // For display only: no outcome stops the removal.
    if (kind.path === "configurations") {
      const removed = linked.filter((l) => remove.includes(String(l.id)));
      for (let i = 0; i < removed.length; i += READ_BATCH) {
        await Promise.all(removed.slice(i, i + READ_BATCH).map(async (l) => {
          const r = await readEndpoint(client, kind.path, String(l.id), false);
          const status = attrsOf(r)["configuration-status-name"];
          if (typeof r !== "string" && typeof status === "string" && status !== "") {
            l.label = labelOf(kind.path, r.id, r.name, undefined, attrsOf(r)[CONFIGURATION_TYPE] ?? null, status);
          }
        }));
      }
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
      label: field.label || name,
      linksTo: kind.plural,
      ids: after.map((l) => l.id),
      before: linked.map((l) => l.label),
      after: after.map((l) => l.label),
      warnings,
      confirmArgs: { field: name, ...(add.length > 0 ? { add } : {}), ...(remove.length > 0 ? { remove } : {}) },
      noop: added.length === 0 && !removing,
    };
  };

  return updateFlexibleAsset(client, args, settings.writableTypeIds, passwordPassthroughTypeIdsEnv, planTag);
}
