/**
 * update_flexible_asset: guarded read-merge-write for IT Glue flexible assets.
 *
 * IT Glue's PATCH /flexible_assets/:id REPLACES the whole traits object
 * ("Any traits you don't specify will be deleted"), so a one-field update must
 * resend every other trait. The existing read path (deserializeResource) camelCases
 * trait keys and drops relationships, so this module does its own RAW reads.
 */

export const FA_ALLOWED_KINDS = ["Text", "Textbox", "Number", "Date", "Select", "Checkbox"] as const;

import { BLOCKED_VALUES_ENV, blockedValueProblem, heldBlockedValue } from "./blocked-values.js";
import { readConfirm } from "./confirm-flag.js";
import { describeAfterRejection, isClientRejection, shortValue, type ActionCheck, type AfterRejection, type Difference } from "./rejected-write.js";
import { rawDocIsRestricted } from "./restricted.js";
import { cardFor, change as cardChange, doneCard, type ChangeCard } from "./write-card.js";

export interface RawResource {
  id: string;
  type?: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, { data?: unknown }>;
}
export interface RawDoc {
  data: RawResource | RawResource[];
  included?: RawResource[];
}

export interface RawClient {
  getRaw(path: string, params?: Record<string, unknown>): Promise<RawDoc>;
  patch<T>(path: string, body?: Record<string, unknown>): Promise<T>;
  post<T>(path: string, body: Record<string, unknown>): Promise<T>;
}

export interface FieldDef {
  /** IT Glue's numeric field id, which survives a rename; null when it could not be read. */
  id: string | null;
  nameKey: string;
  kind: string;
  required: boolean;
  /** True when IT Glue uses this field as the asset's title ("use-for-title"). */
  useForTitle: boolean;
  /** Human label ("name" attribute). */
  label: string;
  /** IT Glue "order" attribute, when numeric. */
  order: number | null;
  /** Parsed Select options; empty when none are defined or the kind is not Select. */
  options: string[];
  /** What a Tag field links to ("tag-type" attribute, e.g. "Domains"); null when not reported. */
  tagType?: string | null;
}

/** What a tag-planning tool gets to work with: the record as read, already past the restriction and type gates. */
export interface TagPlanContext {
  organizationId: string | null;
  /** The record's flexible asset type id. */
  typeId: string;
  fields: FieldDef[];
  traits: Record<string, unknown>;
}

/**
 * A change to ONE Tag field, worked out by the server. An id may come from the caller, but only
 * after the server has read that record and checked it.
 */
export interface TagPlan {
  key: string;
  /** The field's label and the kind of record it links to, when the tool shows them. */
  label?: string;
  linksTo?: string;
  ids: (string | number)[];
  /** Readable values for the preview, instead of bare ids. */
  before: string[];
  after: string[];
  warnings: string[];
  /** The producing tool's own arguments, for the card's Confirm button. */
  confirmArgs: Record<string, unknown>;
  noop: boolean;
}

/** The record an archive or unarchive is about, once every refusal that applies to it has passed. */
export interface ArchiveRecord {
  typeId: string;
  organizationId: string;
  organizationName: string | null;
  name: string | null;
  archived: boolean;
}

/**
 * Archiving or unarchiving a record. IT Glue has no endpoint for it on flexible assets: `archived`
 * is an attribute on the same PATCH that replaces all traits, so it goes through updateFlexibleAsset.
 */
export interface ArchiveChange {
  /** The value `archived` is to end up with. */
  target: boolean;
  /** Why records of this organisation may not be archived or unarchived, or null. */
  organizationProblem: (organizationId: string | null) => string | null;
  /** What to show about the change. Nothing here decides whether it is allowed. */
  describe: (record: ArchiveRecord) => Promise<{ fields: Record<string, unknown>; summary: string; warnings: string[] }>;
}

export interface Snapshot {
  updatedAt: string | null;
  typeId: string;
  traits: Record<string, unknown>;
  relatedItems: number;
  passwords: number;
  name: string | null;
  url: string | null;
}

export type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const INCLUDE = "related_items,passwords";

export function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

export function ok(body: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(body, null, 2) }] };
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function countOf(doc: RawDoc, rel: string, includedType: string): number {
  const res = Array.isArray(doc.data) ? doc.data[0] : doc.data;
  const fromIncluded = (doc.included ?? []).filter((i) => i.type === includedType).length;
  const relData = res?.relationships?.[rel]?.data;
  const fromRel = Array.isArray(relData) ? relData.length : 0;
  return Math.max(fromIncluded, fromRel);
}

export function snapshot(doc: RawDoc): Snapshot {
  const res = Array.isArray(doc.data) ? doc.data[0] : doc.data;
  const attrs = res?.attributes ?? {};
  const traits = isPlainObject(attrs["traits"]) ? (attrs["traits"] as Record<string, unknown>) : {};
  const updatedAt = attrs["updated-at"];
  return {
    updatedAt: typeof updatedAt === "string" ? updatedAt : null,
    typeId: String(attrs["flexible-asset-type-id"] ?? ""),
    traits,
    relatedItems: countOf(doc, "related-items", "related-items"),
    passwords: countOf(doc, "passwords", "passwords"),
    name: typeof attrs["name"] === "string" ? (attrs["name"] as string) : null,
    url: typeof attrs["resource-url"] === "string" ? (attrs["resource-url"] as string) : null,
  };
}

export function idOf(x: unknown): string | number | null {
  if (typeof x === "number" && Number.isInteger(x)) return x;
  if (typeof x === "string" && /^\d+$/.test(x)) return x;
  if (isPlainObject(x)) {
    const id = x["id"];
    if (typeof id === "number" && Number.isInteger(id)) return id;
    if (typeof id === "string" && /^\d+$/.test(id)) return id;
  }
  return null;
}

/**
 * Read shape of a Tag trait -> write shape (one id, or an array of ids).
 * Returns null when the value cannot be converted unambiguously.
 */
export function tagReadToWrite(v: unknown): unknown {
  if (isPlainObject(v) && Array.isArray(v["values"])) {
    const ids = v["values"].map(idOf);
    return ids.every((i) => i !== null) ? ids : null;
  }
  if (Array.isArray(v)) {
    const ids = v.map(idOf);
    return ids.every((i) => i !== null) ? ids : null;
  }
  return idOf(v);
}

/** Said on every preview that would save free text: IT Glue shows it to everyone with read access. */
export const FREE_TEXT_WARNING =
  "Never put a password or login details in a text field such as notes: everyone with IT Glue read access can see it. Check the text before confirming; passwords belong in IT Glue's Passwords.";

export function freeTextWarnings(fields: FieldDef[], requested: Record<string, unknown>): string[] {
  const text = fields.some((f) => {
    const v = requested[f.nameKey];
    return (f.kind === "Text" || f.kind === "Textbox") && typeof v === "string" && v.trim() !== "";
  });
  return text ? [FREE_TEXT_WARNING] : [];
}

/** Canonical form for equality checks. */
export function norm(kind: string, v: unknown): unknown {
  if (kind === "Checkbox") return v === true || v === "true";
  if (v === null || v === undefined || v === "") return null;
  if (kind === "Number") {
    const n = Number(v);
    return Number.isFinite(n) ? n : String(v);
  }
  if (kind === "Tag") {
    // IT Glue returns an unlinked Tag field as an empty list or not at all; both mean "nothing linked".
    const arr = Array.isArray(v) ? v : [v];
    return arr.length === 0 ? null : arr.map(String).sort();
  }
  return String(v);
}

export function validateValue(f: FieldDef, v: unknown): string | null {
  if (v === null) {
    if (f.kind === "Checkbox") return `"${f.nameKey}" (Checkbox) must be true or false`;
    if (f.required) return `"${f.nameKey}" is required and cannot be cleared`;
    return null;
  }
  switch (f.kind) {
    case "Checkbox":
      return typeof v === "boolean" ? null : `"${f.nameKey}" (Checkbox) must be a boolean`;
    case "Number":
      return (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)))
        ? null
        : `"${f.nameKey}" (Number) must be a number or numeric string`;
    case "Date":
      return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? null : `"${f.nameKey}" (Date) must be YYYY-MM-DD`;
    default:
      return typeof v === "string" ? null : `"${f.nameKey}" (${f.kind}) must be a string`;
  }
}

/**
 * IT Glue returns Select options as one newline-separated string in the field's
 * `options` attribute. Trim each, drop blanks.
 */
export function parseSelectOptions(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  return raw.split(/\r?\n/).map((o) => o.trim()).filter((o) => o !== "");
}

/**
 * Shared by create and update: refuses a Select value that is not one of the
 * field's options (exact match; the options are trimmed, the value is compared
 * as supplied). Returns null when the field is not a Select, the value is not a
 * string, or the field has no parseable options (check skipped).
 */
export function checkSelectOption(f: FieldDef, value: unknown): string | null {
  if (f.kind !== "Select" || typeof value !== "string" || f.options.length === 0) return null;
  if (f.options.includes(value)) return null;
  return `"${f.nameKey}" (Select) value ${JSON.stringify(value)} is not one of its options: ${f.options.map((o) => JSON.stringify(o)).join(", ")}`;
}

/**
 * True when a supplied value sits on a Select field whose options could not be
 * read, so checkSelectOption failed open and the value was NOT validated.
 * Callers surface this to the caller (ITG-018 follow-up).
 */
export function unvalidatedSelect(f: FieldDef, value: unknown): boolean {
  return f.kind === "Select" && typeof value === "string" && f.options.length === 0;
}

/** Output fields for unvalidated Select values; empty object when there are none. */
export function unvalidatedSelectOutput(keys: string[]): { unvalidated_select_fields?: string[]; warning?: string } {
  if (keys.length === 0) return {};
  return {
    unvalidated_select_fields: keys,
    warning: `Select field(s) ${keys.join(", ")} had no readable options in IT Glue, so their values were not checked; confirm they match an option in IT Glue.`,
  };
}

/**
 * Single place that reads a Select field's options from its attributes.
 * Prefers `default-value` (documented); falls back to `options` in case a
 * response ever carries it. Returns [] when neither yields a choice, in which
 * case callers fail open (no validation) and say so.
 */
export function selectOptionsFromAttributes(attrs: Record<string, unknown> | undefined): string[] {
  const primary = parseSelectOptions(attrs?.["default-value"]);
  return primary.length > 0 ? primary : parseSelectOptions(attrs?.["options"]);
}

const readFieldId = (id: unknown): string | null =>
  (typeof id === "string" || typeof id === "number") && /^[1-9]\d*$/.test(String(id)) ? String(id) : null;

/** The type gate shared by every flexible asset write (empty or unset = nothing is writable). */
export const isWritableType = (writableTypeIdsEnv: string | undefined, typeId: string): boolean =>
  (writableTypeIdsEnv ?? "").split(",").map((s) => s.trim()).filter(Boolean).includes(typeId);

export async function readFields(client: RawClient, typeId: string): Promise<FieldDef[]> {
  const doc = await client.getRaw(
    `/flexible_asset_types/${typeId}/relationships/flexible_asset_fields`,
    { page: { size: 1000, number: 1 } }
  );
  const list = Array.isArray(doc.data) ? doc.data : [doc.data];
  return list.map((r) => ({
    id: readFieldId(r.id),
    nameKey: String(r.attributes?.["name-key"] ?? ""),
    kind: String(r.attributes?.["kind"] ?? ""),
    required: r.attributes?.["required"] === true,
    useForTitle: r.attributes?.["use-for-title"] === true,
    label: String(r.attributes?.["name"] ?? ""),
    order: typeof r.attributes?.["order"] === "number" ? (r.attributes["order"] as number) : null,
    options: String(r.attributes?.["kind"] ?? "") === "Select" ? selectOptionsFromAttributes(r.attributes) : [],
    tagType: typeof r.attributes?.["tag-type"] === "string" ? (r.attributes["tag-type"] as string) : null,
  }));
}

/** Required fields that would still be empty in the full trait set. IT Glue refuses a write that leaves one empty. */
function emptyRequiredFields(fields: FieldDef[], sent: Record<string, unknown>): FieldDef[] {
  return fields.filter((f) => {
    if (!f.required || f.kind === "Header" || f.kind === "Checkbox") return false;
    const v = sent[f.nameKey];
    return v === undefined || v === null || (typeof v === "string" && v.trim() === "") || (Array.isArray(v) && v.length === 0);
  });
}

/** Fields that differ between two snapshots. Password ids are never shown. */
function traitDifferences(fields: FieldDef[], before: Snapshot, after: Snapshot, requested: Record<string, unknown>): Difference[] {
  const kinds = new Map(fields.map((f) => [f.nameKey, f.kind]));
  const comparable = (kind: string, v: unknown): unknown => {
    if (kind !== "Tag" || v === null || v === undefined) return norm(kind, v);
    const ids = tagReadToWrite(v);
    return ids === null ? v : norm(kind, ids);
  };
  // A Tag value that is not ids may hold anything, secrets included: compare it, never print it.
  const shown = (kind: string, raw: unknown, compared: unknown) =>
    kind === "Tag" && raw !== null && raw !== undefined && tagReadToWrite(raw) === null ? "(could not be read as ids)" : shortValue(compared);
  const out: Difference[] = [];
  const count = (text: string) => out.push({ text, kind: "other" });
  for (const k of new Set([...Object.keys(before.traits), ...Object.keys(after.traits)])) {
    const kind = kinds.get(k) ?? "";
    const was = isPlainObject(before.traits[k]) && kind !== "Tag" ? JSON.stringify(before.traits[k]) : before.traits[k];
    const now = isPlainObject(after.traits[k]) && kind !== "Tag" ? JSON.stringify(after.traits[k]) : after.traits[k];
    const a = comparable(kind, was);
    const b = comparable(kind, now);
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    out.push({
      text: kind === "Password" ? `${k}: password link changed` : `${k}: was ${shown(kind, was, a)}, now ${shown(kind, now, b)}`,
      kind: !(k in requested) ? "other" : JSON.stringify(b) === JSON.stringify(norm(kind, requested[k])) ? "applied" : "altered",
    });
  }
  if (after.relatedItems !== before.relatedItems) count(`related items count ${before.relatedItems} -> ${after.relatedItems}`);
  if (after.passwords !== before.passwords) count(`passwords count ${before.passwords} -> ${after.passwords}`);
  return out;
}

const archivedOf = (doc: RawDoc): unknown => (Array.isArray(doc.data) ? doc.data[0] : doc.data)?.attributes?.["archived"];

/** IT Glue accepted the archive or unarchive, but what it saved could not be read back. */
function unverified(id: string, record: Record<string, unknown>, card: ChangeCard): ToolResult {
  const message = "IT Glue accepted the change, but the record could not be re-read to verify it, so the outcome is unclear (an archived record may not be readable this way). Check the record in IT Glue, and do not retry.";
  const done = doneCard(card, { written: true, verified: null, differences: [message], id });
  return {
    content: [{ type: "text", text: `WRITE SENT BUT NOT VERIFIED: ${message}\n${JSON.stringify({ written: true, ...record, verified: null, _card: done }, null, 2)}` }],
    isError: true,
  };
}

export async function updateFlexibleAsset(
  client: RawClient,
  args: Record<string, unknown> | undefined,
  writableTypeIdsEnv: string | undefined,
  passwordPassthroughTypeIdsEnv?: string,
  /** Server-side only: works out one Tag change instead of taking traits from the caller. */
  planTag?: (ctx: TagPlanContext) => Promise<TagPlan | ToolResult>,
  /** Server-side only: sets `archived` instead of changing traits. */
  archive?: ArchiveChange
): Promise<ToolResult> {
  const idStr = String(args?.["id"] ?? "");
  if (!/^[1-9]\d*$/.test(idStr)) return fail("id must be a positive integer");
  const serverMade = planTag !== undefined || archive !== undefined;
  const supplied = serverMade ? {} : args?.["traits"];
  if (!isPlainObject(supplied) || (!serverMade && Object.keys(supplied).length === 0)) {
    return fail("traits must be a non-empty object of trait name-key -> value");
  }
  let requested: Record<string, unknown> = supplied;
  const flag = readConfirm(args);
  if (flag.error) return fail(flag.error);
  const confirm = flag.confirm;
  const expectedUpdatedAt =
    typeof args?.["expected_updated_at"] === "string" ? (args["expected_updated_at"] as string) : undefined;

  if (confirm && expectedUpdatedAt === undefined) {
    return fail("confirm=true requires expected_updated_at: run the preview first and pass its updated_at as expected_updated_at; nothing was written");
  }

  // 1. Raw read.
  const rawBefore = await client.getRaw(`/flexible_assets/${idStr}`, { include: INCLUDE });
  const rawRes = Array.isArray(rawBefore.data) ? rawBefore.data[0] : rawBefore.data;
  if (rawRes?.attributes?.["restricted"] === true) {
    return fail("This record is restricted in IT Glue and cannot be shown or changed through this connector. Nothing was written.");
  }
  const before = snapshot(rawBefore);
  if (!before.typeId) return fail("could not determine the record's flexible asset type; nothing written");

  // 2. Type gate (empty/unset = refuse everything).
  if (!isWritableType(writableTypeIdsEnv, before.typeId)) {
    return fail(
      `flexible asset type ${before.typeId} is not enabled for writes (ITGLUE_FA_WRITABLE_TYPE_IDS). Nothing was written.`
    );
  }

  const organization = idOf(rawRes?.attributes?.["organization-id"]);
  const organizationId = organization === null ? null : String(organization);
  const archived = rawRes?.attributes?.["archived"];
  if (archive) {
    const refused = archive.organizationProblem(organizationId);
    if (refused) return fail(`${refused}. Nothing was written.`);
    if (typeof archived !== "boolean") {
      return fail("IT Glue did not report whether this record is archived, so it can be neither archived nor unarchived here. Nothing was written.");
    }
  }
  if (!isPlainObject(rawRes?.attributes?.["traits"])) {
    return fail("IT Glue returned no readable traits for this record, and a write without them would delete them. Nothing was written.");
  }

  const passthroughTypes = (passwordPassthroughTypeIdsEnv ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const passwordPassthrough = passthroughTypes.includes(before.typeId);

  // 3. Field definitions.
  const fields = await readFields(client, before.typeId);
  const byKey = new Map(fields.map((f) => [f.nameKey, f]));

  // 4. Validate the request.
  const unvalidated: string[] = [];
  for (const [key, value] of Object.entries(requested)) {
    const f = byKey.get(key);
    if (!f) return fail(`"${key}" is not a field of this asset type. Use the kebab-case name-key. Nothing was written.`);
    if (f.kind === "Password") return fail(`field "${key}" is a Password field; password traits can never be supplied. Nothing was written.`);
    if (!(FA_ALLOWED_KINDS as readonly string[]).includes(f.kind)) {
      return fail(
        `field "${key}" has kind ${f.kind}, which this tool does not write (allowed: ${FA_ALLOWED_KINDS.join(", ")}). Nothing was written.`
      );
    }
    // Only caller-supplied keys are checked; stored values resent from the record are not.
    const problem = validateValue(f, value) ?? checkSelectOption(f, value);
    if (problem) return fail(`${problem}. Nothing was written.`);
    if (unvalidatedSelect(f, value)) unvalidated.push(key);
  }

  const blocked = blockedValueProblem(process.env[BLOCKED_VALUES_ENV], before.typeId, byKey.keys(), requested);
  if (blocked) return fail(`${blocked}. Nothing was written.`);

  let plan: TagPlan | null = null;
  if (planTag) {
    const planned = await planTag({ organizationId, typeId: before.typeId, fields, traits: before.traits });
    if ("content" in planned) return planned;
    plan = planned;
    requested = { [plan.key]: plan.ids };
  }

  // 5. Build the full trait set from the current raw values.
  const orphan = Object.keys(before.traits).filter((k) => !byKey.has(k));
  if (orphan.length > 0) {
    return fail(
      `record has traits not defined by its type (${orphan.join(", ")}); a full-set write would delete them. Nothing was written.`
    );
  }
  const full: Record<string, unknown> = {};
  const passwordKeys: string[] = [];
  for (const f of fields) {
    if (f.kind === "Header") continue;
    const cur = before.traits[f.nameKey];
    const present = cur !== null && cur !== undefined;
    if (f.kind === "Password") {
      if (!present) continue;
      if (!passwordPassthrough) {
        return fail(`field "${f.nameKey}" is a Password field with a value; passwords are only passed through for types listed in ITGLUE_FA_PASSWORD_PASSTHROUGH_TYPE_IDS. Nothing was written.`);
      }
      const pid = idOf(cur);
      if (pid === null || Array.isArray(cur) || isPlainObject(cur)) {
        return fail(`Password field "${f.nameKey}" is not a bare id; cannot pass it through. Nothing was written.`);
      }
      full[f.nameKey] = pid;
      passwordKeys.push(f.nameKey);
      continue;
    }
    if (f.kind === "Upload") {
      if (present) {
        return fail(`field "${f.nameKey}" is an Upload field with a value; this version cannot round-trip uploads safely. Nothing was written.`);
      }
      continue;
    }
    if (f.kind === "Checkbox") {
      const on = cur === true || cur === "true";
      const off = !present || cur === false || cur === "false" || cur === "";
      // Resending a guess would change it, unless this write is what sets it.
      if (!on && !off && !(f.nameKey in requested)) {
        return fail(`Checkbox field "${f.nameKey}" has a value that cannot be read as true or false. Nothing was written.`);
      }
      full[f.nameKey] = on;
      continue;
    }
    if (!present) continue;
    if (f.kind === "Tag") {
      const w = tagReadToWrite(cur);
      if (w === null) {
        return fail(`Tag field "${f.nameKey}" has a value that cannot be converted to ids unambiguously. Nothing was written.`);
      }
      full[f.nameKey] = w;
      continue;
    }
    if (["Text", "Textbox", "Number", "Date", "Select", "Percent"].includes(f.kind)) {
      full[f.nameKey] = cur;
      continue;
    }
    return fail(`field "${f.nameKey}" has unsupported kind ${f.kind} with a value. Nothing was written.`);
  }
  const sent: Record<string, unknown> = { ...full };
  for (const [k, v] of Object.entries(requested)) sent[k] = v;

  // Archiving hides a record, so one already holding a blocked value (an accepted risk, say) stays in view.
  if (archive) {
    const held = heldBlockedValue(process.env[BLOCKED_VALUES_ENV], before.typeId, full);
    if (held) {
      return fail(`"${held.key}" on this record is "${held.value}", a value ${BLOCKED_VALUES_ENV} blocks on this server, so the record cannot be archived or unarchived through this connector; do that in IT Glue. Nothing was written.`);
    }
  }

  const empty = emptyRequiredFields(fields, sent);
  if (empty.length > 0) {
    return fail(
      `required field(s) ${empty.map((f) => `"${f.nameKey}"${f.label ? ` (${f.label})` : ""}`).join(", ")} would be empty on this record, and IT Glue refuses to save it that way. Fill ${empty.length === 1 ? "it" : "them"} in first; if this tool cannot set ${empty.length === 1 ? "it" : "them"}, do it in IT Glue. Nothing was written.`
    );
  }

  const changes = plan
    ? [{ key: plan.key, ...(plan.linksTo ? { label: plan.label, links_to: plan.linksTo } : {}), before: plan.before as unknown, after: plan.after as unknown }]
    : Object.keys(requested).map((k) => ({
        key: k,
        before: k in before.traits ? before.traits[k] : null,
        after: requested[k],
      }));
  const warnings = plan ? plan.warnings : freeTextWarnings(fields, requested);
  const planNotes = warnings.length > 0 ? { warnings } : {};
  const untouched = Object.keys(full).filter((k) => !(k in requested) && !passwordKeys.includes(k));
  const passwordNotes = passwordKeys.map((k) => `${k}: link resent; the password value was not checked`);

  const baseCard = (confirmArgs: Record<string, unknown> | null): ChangeCard =>
    cardFor(
      "update", "flexible asset", before.name, before.url,
      changes.map((c) => cardChange(c.key, c.before, c.after, plan?.linksTo ? `${plan.label} (${plan.linksTo})` : undefined)),
      [...warnings, ...(unvalidated.length > 0 ? [unvalidatedSelectOutput(unvalidated).warning as string] : [])],
      confirmArgs
    );

  // 5b. Archive or unarchive: what is shown, and the two outcomes that stop before a write.
  let archiving: { record: Record<string, unknown>; card: (confirmArgs: Record<string, unknown> | null) => ChangeCard } | null = null;
  if (archive) {
    const current = archived as boolean;
    const shown = await archive.describe({
      typeId: before.typeId,
      organizationId: organizationId as string,
      organizationName: typeof rawRes?.attributes?.["organization-name"] === "string" ? (rawRes.attributes["organization-name"] as string) : null,
      name: before.name,
      archived: current,
    });
    const warnings = [...shown.warnings];
    const card = (confirmArgs: Record<string, unknown> | null): ChangeCard =>
      cardFor(archive.target ? "archive" : "unarchive", "flexible asset", before.name, before.url, [], warnings, confirmArgs, shown.summary);
    const record = { id: idStr, record: before.name, ...shown.fields };
    archiving = { record, card };

    if (current === archive.target) {
      const state = current ? "already archived" : "not archived";
      warnings.splice(0, warnings.length, `The flexible asset is ${state}.`, "Nothing would change.");
      return ok({
        preview: !confirm,
        written: false,
        ...record,
        archived: current,
        note: `This flexible asset is ${state}, so there is nothing to ${archive.target ? "archive" : "unarchive"}. Nothing was written.`,
        _card: card(null),
      });
    }
    if (before.updatedAt === null) {
      if (confirm) return fail("the record reports no updated-at, so the write cannot be guarded; nothing was written");
      warnings.push("The record reports no updated-at, so a guarded write cannot be offered for it.");
    }
    if (!confirm) {
      return ok({
        preview: true,
        written: false,
        ...record,
        updated_at: before.updatedAt,
        archived: current,
        changes: [],
        summary: shown.summary,
        warnings,
        untouchedKeysResent: untouched,
        passwordTraits: passwordNotes,
        relatedItems: before.relatedItems,
        passwords: before.passwords,
        updated_at_note: "Pass this value back as expected_updated_at when calling with confirm=true.",
        note: "Nothing was written. Call again with the same arguments plus confirm=true and expected_updated_at set to updated_at above (required) to write.",
        _card: card(before.updatedAt === null ? null : { id: idStr, confirm: true, expected_updated_at: before.updatedAt }),
      });
    }
  }

  // 6. Preview (default): nothing written.
  if (!confirm) {
    return ok({
      preview: true,
      written: false,
      id: idStr,
      flexibleAssetTypeId: before.typeId,
      updated_at: before.updatedAt,
      updated_at_note: "Pass this value back as expected_updated_at when calling with confirm=true.",
      changes,
      untouchedKeysResent: untouched,
      passwordTraits: passwordNotes,
      relatedItems: before.relatedItems,
      passwords: before.passwords,
      ...planNotes,
      ...unvalidatedSelectOutput(unvalidated),
      note: plan?.noop ? "Nothing was written, and nothing would change." : "Nothing was written. IT Glue replaces all traits on PATCH, so the untouched keys are resent. Call again with confirm=true (and expected_updated_at set to updated_at above, which is required) to write.",
      _card: baseCard(
        plan?.noop ? null : { id: idStr, ...(plan ? plan.confirmArgs : { traits: requested }), confirm: true, expected_updated_at: before.updatedAt }
      ),
    });
  }
  if (plan?.noop) return fail("nothing would change; nothing was written");

  // 7. Re-check updated-at just before writing.
  const recheck = snapshot(await client.getRaw(`/flexible_assets/${idStr}`));
  if (recheck.updatedAt !== before.updatedAt) {
    return fail(
      `record changed during this operation (updated-at ${before.updatedAt} -> ${recheck.updatedAt}). Nothing was written; re-run the preview.`
    );
  }
  if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== before.updatedAt) {
    return fail(
      `record updated-at is ${before.updatedAt}, not the expected ${expectedUpdatedAt}. Nothing was written; re-run the preview.`
    );
  }

  try {
    await client.patch(`/flexible_assets/${idStr}`, {
      data: { type: "flexible-assets", attributes: { traits: sent, ...(archive ? { archived: archive.target } : {}) } },
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    let state = "The outcome is unknown; re-read the record before retrying.";
    if (isClientRejection(e)) {
      let found: AfterRejection = "unreadable";
      let check: ActionCheck = "notMet";
      try {
        const now = await client.getRaw(`/flexible_assets/${idStr}`, { include: INCLUDE });
        found = rawDocIsRestricted(now) ? "restricted" : traitDifferences(fields, before, snapshot(now), requested);
        if (archive && Array.isArray(found)) {
          const value = archivedOf(now);
          check = typeof value !== "boolean" ? "blind" : value === archive.target ? "met" : "notMet";
          if (value !== archived) found.push({ text: `archived: was ${String(archived)}, now ${String(value)}`, kind: check === "met" ? "other" : "altered" });
        }
      } catch { /* stays unreadable */ }
      state = describeAfterRejection(found, check);
    }
    return fail(`IT Glue rejected the PATCH: ${msg}. ${state}`);
  }

  // 8. Verify with a fresh raw read.
  let rawAfter: RawDoc;
  try {
    rawAfter = await client.getRaw(`/flexible_assets/${idStr}`, { include: INCLUDE });
    if (archiving && rawDocIsRestricted(rawAfter)) throw new Error("restricted");
  } catch (e) {
    if (!archiving) throw e;
    return unverified(idStr, archiving.record, archiving.card(null));
  }
  const after = snapshot(rawAfter);
  const diffs: string[] = [];
  if (archive && archivedOf(rawAfter) !== archive.target) {
    diffs.push(`archived: expected ${archive.target} but found ${JSON.stringify(archivedOf(rawAfter) ?? null)} (requested change)`);
  }
  for (const f of fields) {
    if (f.kind === "Password" && passwordKeys.includes(f.nameKey)) {
      const now = after.traits[f.nameKey];
      if (now === undefined || now === null || String(idOf(now)) !== String(sent[f.nameKey])) {
        diffs.push(`${f.nameKey}: password id changed or missing after write`);
      }
      continue;
    }
    if (f.kind === "Header" || f.kind === "Password" || f.kind === "Upload") continue;
    const k = f.nameKey;
    const raw = after.traits[k];
    let got: unknown = raw;
    if (f.kind === "Tag" && raw !== undefined && raw !== null) {
      const c = tagReadToWrite(raw);
      if (c === null) {
        diffs.push(`${k}: tag value after write cannot be read back as ids`);
        continue;
      }
      got = c;
    }
    const want = k in sent ? sent[k] : null;
    if (JSON.stringify(norm(f.kind, got)) !== JSON.stringify(norm(f.kind, want))) {
      diffs.push(
        `${k}: expected ${JSON.stringify(want)} but found ${JSON.stringify(got ?? null)}${k in requested ? " (requested change)" : " (should be unchanged)"}`
      );
    }
  }
  for (const k of Object.keys(after.traits)) {
    if (!byKey.has(k)) diffs.push(`${k}: unexpected trait present after write`);
  }
  if (after.relatedItems !== before.relatedItems) {
    diffs.push(`related items count ${before.relatedItems} -> ${after.relatedItems}`);
  }
  if (after.passwords !== before.passwords) {
    diffs.push(`passwords count ${before.passwords} -> ${after.passwords}`);
  }

  const verification = {
    verified: diffs.length === 0,
    changedKeysMatch: !diffs.some((d) => d.endsWith("(requested change)")),
    otherKeysUnchanged: !diffs.some((d) => d.endsWith("(should be unchanged)") || d.includes("unexpected trait")),
    relatedItems: { before: before.relatedItems, after: after.relatedItems },
    passwords: { before: before.passwords, after: after.passwords },
    differences: diffs,
  };
  const doneC = doneCard(archiving ? archiving.card(null) : baseCard(null), { written: true, verified: diffs.length === 0, differences: diffs, id: idStr });
  const outcome = archiving ? { ...archiving.record, archived: archivedOf(rawAfter) ?? null } : {};
  if (diffs.length > 0) {
    return {
      content: [
        {
          type: "text",
          text: `WRITE APPLIED BUT VERIFICATION FAILED: ${diffs.join("; ")}\n${JSON.stringify({ ...outcome, ...verification, ...unvalidatedSelectOutput(unvalidated), _card: doneC }, null, 2)}`,
        },
      ],
      isError: true,
    };
  }
  return ok({
    written: true,
    id: idStr,
    updatedAt: after.updatedAt,
    changes,
    untouchedKeysResent: untouched,
    passwordTraits: passwordNotes,
    ...planNotes,
    verification,
    ...unvalidatedSelectOutput(unvalidated),
    ...outcome,
    _card: doneC,
  });
}
