/**
 * IT Glue domains: list an organisation's domains, and link or unlink them on a flexible asset's
 * Domains tag field.
 *
 * IT Glue's documented API can only LIST domains (GET /domains and
 * GET /organizations/:id/relationships/domains). There is no create, update or delete, so a domain
 * IT Glue does not hold yet has to be added in its web UI.
 */
import { isRestrictedItem } from "./restricted.js";
import {
  fail, idOf, isPlainObject, ok, updateFlexibleAsset,
  type FieldDef, type RawClient, type RawResource, type TagPlan, type TagPlanContext, type ToolResult,
} from "./flexible-asset-update.js";

const PAGE_SIZE = 1000;
const MAX_PAGES = 10;
const MAX_NAMES = 50;

export const DOMAIN_TYPES_ENV = "ITGLUE_FA_DOMAIN_TYPE_IDS";

interface Domain {
  id: string;
  name: string;
  attributes: Record<string, unknown>;
}

const canon = (s: string) => s.trim().toLowerCase().replace(/\.$/, "");

/** Every unrestricted domain of one organisation. Throws rather than return a partial list. */
async function readDomains(client: RawClient, orgId: string): Promise<{ domains: Domain[]; hidden: number; unattributed: number }> {
  const all: RawResource[] = [];
  for (let page = 1; ; page++) {
    const doc = await client.getRaw(`/organizations/${orgId}/relationships/domains`, { page: { size: PAGE_SIZE, number: page } });
    all.push(...(Array.isArray(doc.data) ? doc.data : doc.data ? [doc.data] : []));
    const next = (doc as { meta?: Record<string, unknown> }).meta?.["next-page"];
    if (next === null || next === undefined || next === "") break;
    if (page >= MAX_PAGES) throw new Error(`organisation ${orgId} has more than ${PAGE_SIZE * MAX_PAGES} domains`);
  }
  // Same-organisation check on every row: never trust the path alone for what may be linked.
  const own = all.filter((r) => String(r.attributes?.["organization-id"] ?? "") === orgId);
  const visible = own.filter((r) => !isRestrictedItem(r));
  return {
    hidden: own.length - visible.length,
    unattributed: all.length - own.length,
    domains: visible.map((r) => ({ id: String(r.id), name: String(r.attributes?.["name"] ?? ""), attributes: r.attributes ?? {} })),
  };
}

export async function listDomains(client: RawClient, args: Record<string, unknown> | undefined): Promise<ToolResult> {
  const org = String(args?.["organization_id"] ?? "");
  if (!/^[1-9]\d*$/.test(org)) return fail("organization_id must be a positive integer");
  const { domains, hidden, unattributed } = await readDomains(client, org);
  return ok({
    organization_id: org,
    count: domains.length,
    domains: domains
      .map((d) => ({
        id: d.id,
        name: d.name,
        registrar: d.attributes["registrar-name"] ?? null,
        expires_on: d.attributes["expires-on"] ?? null,
        updated_at: d.attributes["updated-at"] ?? null,
        url: d.attributes["resource-url"] ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    ...(hidden > 0 ? { _hidden_restricted: hidden } : {}),
    ...(unattributed > 0
      ? { _dropped_rows: unattributed, warning: `INCOMPLETE: IT Glue returned ${unattributed} row(s) that are not marked as belonging to this organisation, so they were left out. Check the list in IT Glue.` }
      : {}),
    note: "IT Glue's API can only list domains. Adding, changing or removing a domain itself has to be done in IT Glue.",
  });
}

function readNames(v: unknown, label: string): string[] | string {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x.trim() !== "")) return `${label} must be a list of domain names`;
  if (v.length > MAX_NAMES) return `${label} takes at most ${MAX_NAMES} domain names`;
  return [...new Set((v as string[]).map(canon))];
}

const isDomainsType = (t: unknown) => typeof t === "string" && t.toLowerCase().replace(/[^a-z]/g, "") === "domains";

/** The type's one Tag field that links to domains, or why there is none. */
function domainField(fields: FieldDef[], traits: Record<string, unknown>): FieldDef | string {
  const found = fields.filter((f) => {
    if (f.kind !== "Tag") return false;
    if (f.tagType) return isDomainsType(f.tagType);
    const cur = traits[f.nameKey];
    return isPlainObject(cur) && isDomainsType(cur["type"]);
  });
  if (found.length === 1) return found[0];
  return found.length === 0
    ? "this record's asset type has no field that links to domains"
    : `this record's asset type has more than one field that links to domains (${found.map((f) => f.nameKey).join(", ")}), so the field to change is ambiguous`;
}

export async function updateAssetDomains(
  client: RawClient,
  args: Record<string, unknown> | undefined,
  writableTypeIdsEnv: string | undefined,
  domainTypeIdsEnv: string | undefined,
  passwordPassthroughTypeIdsEnv?: string
): Promise<ToolResult> {
  const add = readNames(args?.["add"], "add");
  if (typeof add === "string") return fail(`${add}. Nothing was written.`);
  const remove = readNames(args?.["remove"], "remove");
  if (typeof remove === "string") return fail(`${remove}. Nothing was written.`);
  if (add.length + remove.length === 0) return fail("give at least one domain name in add or remove. Nothing was written.");
  const both = add.filter((n) => remove.includes(n));
  if (both.length > 0) return fail(`${both.join(", ")} is in both add and remove. Nothing was written.`);

  // A type must be on BOTH lists: writable at all, and opened for domain links.
  const list = (s: string | undefined) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const domainTypes = list(domainTypeIdsEnv);
  const types = list(writableTypeIdsEnv).filter((t) => domainTypes.includes(t));
  if (types.length === 0) return fail(`update_asset_domains is not enabled on this server (${DOMAIN_TYPES_ENV}). Nothing was written.`);

  const planTag = async (ctx: TagPlanContext): Promise<TagPlan | ToolResult> => {
    const field = domainField(ctx.fields, ctx.traits);
    if (typeof field === "string") return fail(`${field}. Nothing was written.`);
    if (ctx.organizationId === null) return fail("could not determine which organisation this record belongs to. Nothing was written.");

    const cur = ctx.traits[field.nameKey];
    const values: unknown[] = isPlainObject(cur) && Array.isArray(cur["values"]) ? (cur["values"] as unknown[])
      : Array.isArray(cur) ? cur : cur === null || cur === undefined ? [] : [cur];
    const linked: { id: string | number; name: string }[] = [];
    for (const v of values) {
      const id = idOf(v);
      if (id === null) return fail(`"${field.nameKey}" holds a value that cannot be read as a domain. Nothing was written.`);
      linked.push({ id, name: isPlainObject(v) && typeof v["name"] === "string" ? v["name"] : `domain ${id}` });
    }

    const warnings: string[] = [];
    const toAdd: { id: string | number; name: string }[] = [];
    if (add.length > 0) {
      let domains: Domain[];
      let unattributed: number;
      try {
        ({ domains, unattributed } = await readDomains(client, ctx.organizationId));
      } catch {
        return fail("this organisation's domains could not be read, so the names cannot be checked. Nothing was written.");
      }
      const missing: string[] = [];
      for (const name of add) {
        if (linked.some((l) => canon(l.name) === name)) {
          warnings.push(`${name} is already on this record.`);
          continue;
        }
        const hits = domains.filter((d) => canon(d.name) === name);
        const id = hits.length === 1 ? idOf(hits[0].id) : null;
        if (hits.length > 1) return fail(`${name} is in this organisation's IT Glue domain list ${hits.length} times, so which one to link is ambiguous. Nothing was written.`);
        if (id === null) missing.push(name);
        else toAdd.push({ id: Number(id), name: hits[0].name });
      }
      if (missing.length > 0) {
        return fail(`${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not in this organisation's IT Glue domain list, or not available through this connector.${unattributed > 0 ? ` (${unattributed} row(s) IT Glue returned were left out because they are not marked as belonging to this organisation.)` : ""} Check in IT Glue; its API cannot add domains, so a missing one has to be added there first. Nothing was written.`);
      }
    }
    for (const name of remove) {
      if (!linked.some((l) => canon(l.name) === name)) warnings.push(`${name} is not on this record.`);
    }
    const after = [...linked.filter((l) => !remove.includes(canon(l.name))), ...toAdd];
    if (after.length === 0) return fail("this would leave the record with no domains. Nothing was written.");
    return {
      key: field.nameKey,
      ids: after.map((d) => d.id),
      before: linked.map((d) => d.name),
      after: after.map((d) => d.name),
      warnings,
      confirmArgs: { ...(add.length > 0 ? { add } : {}), ...(remove.length > 0 ? { remove } : {}) },
      noop: toAdd.length === 0 && after.length === linked.length,
    };
  };

  return updateFlexibleAsset(client, args, types.join(","), passwordPassthroughTypeIdsEnv, planTag);
}
