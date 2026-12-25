/**
 * Preview-by-default guards for the document, section, location, attachment and
 * configuration-archive write tools. Same contract as update/create_flexible_asset:
 *
 *  - Default call = preview: returns what would change (plus the record's
 *    updated_at, or a preview_token for creates) and writes nothing.
 *  - confirm=true on an EXISTING record requires expected_updated_at, refused if
 *    missing or stale. confirm=true on a CREATE requires the preview_token of an
 *    identical preview (HMAC, 10 minute expiry).
 *  - After writing, the record is re-read and verified where the API allows.
 *
 * Every result carries a normalised `_card` for the shared change card.
 */
import { createHmac, timingSafeEqual, createHash } from "node:crypto";
import { PREVIEW_TOKEN_TTL_SECONDS, tokenKey } from "./flexible-asset-create.js";
import { fail, isPlainObject, ok, type RawClient, type RawDoc, type RawResource, type ToolResult } from "./flexible-asset-update.js";
import { detectConfigSync, readConfigurationRaw } from "./configuration-sync.js";
import { isConfirm, readConfirm } from "./confirm-flag.js";
import { attributeDifferences, describeAfterRejection, isClientRejection, REFUSED_CREATE_NOTE, type ActionCheck, type AfterRejection } from "./rejected-write.js";
import { consumePreviewToken } from "./token-replay.js";
import { parentRestrictionRefusal, RESTRICTED_MESSAGE } from "./restricted.js";
import {
  attrOf,
  cardFor,
  change,
  previewBody,
  type CardAction,
  type CardChange,
  type ChangeCard,
  fmtValue,
} from "./write-card.js";

export interface WriteClient extends RawClient {
  delete(path: string): Promise<void>;
  /** POST returning every record in the response (post returns only the first). */
  postAll?<T>(path: string, body: Record<string, unknown>): Promise<T[]>;
  request<T>(path: string, params?: Record<string, unknown>): Promise<{ data: T[]; meta: unknown }>;
}

type Args = Record<string, unknown>;

const TOKEN_SKEW_SECONDS = 30;

/** Parent restriction check (fails closed) returning this module's ToolResult shape, or null when clear. */
async function parentGate(client: WriteClient, parentPath: string): Promise<ToolResult | null> {
  const refusal = await parentRestrictionRefusal(client, parentPath);
  if (!refusal) return null;
  return fail(((refusal.content[0] as { text: string }).text).replace(/^Error: /, "") + " Nothing was written.");
}

// ---------------------------------------------------------------- tokens ---

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (isPlainObject(v)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) out[k] = canonical(v[k]);
    return out;
  }
  return v;
}

export function stripControl(args: Args): Args {
  const rest: Args = { ...args };
  delete rest["confirm"];
  delete rest["preview_token"];
  delete rest["expected_updated_at"];
  return rest;
}

function signToken(key: Buffer, tool: string, args: Args, issuedAt: number): string {
  const body = JSON.stringify({ tool, args: canonical(stripControl(args)), issued_at: issuedAt });
  return `${issuedAt}.${createHmac("sha256", key).update(body).digest("hex")}`;
}

function checkToken(key: Buffer, tool: string, args: Args, now: number): string | null {
  const supplied = typeof args["preview_token"] === "string" ? (args["preview_token"] as string) : undefined;
  const m = supplied ? /^(\d{1,12})\.([0-9a-f]{64})$/.exec(supplied) : null;
  if (!m) return "confirm=true requires the preview_token of an identical preview: run the preview first and pass its preview_token; nothing was written";
  const issuedAt = Number(m[1]);
  if (issuedAt > now + TOKEN_SKEW_SECONDS) return "the preview_token is dated in the future and is refused; run the preview again; nothing was written";
  if (now - issuedAt > PREVIEW_TOKEN_TTL_SECONDS) {
    return `the preview_token has expired (valid for ${PREVIEW_TOKEN_TTL_SECONDS} seconds): run the preview again; nothing was written`;
  }
  const expected = Buffer.from(signToken(key, tool, args, issuedAt));
  const got = Buffer.from(supplied as string);
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) {
    return "the preview_token does not match these arguments (or was not issued by this server): run the preview first and pass its preview_token; nothing was written";
  }
  return null;
}

// --------------------------------------------------------------- helpers ---

export function res(doc: RawDoc): RawResource | undefined {
  return Array.isArray(doc.data) ? doc.data[0] : doc.data;
}

export function posInt(v: unknown): string | null {
  const s = String(v ?? "");
  return /^[1-9]\d*$/.test(s) ? s : null;
}

function writeError(what: string, e: unknown, afterRejection: string): ToolResult {
  const msg = e instanceof Error ? e.message : String(e);
  return fail(
    `IT Glue rejected the ${what}: ${msg}. ${isClientRejection(e) ? afterRejection : "The outcome is unknown; re-read the record before retrying."}`
  );
}

export function finish(
  card: ChangeCard,
  fields: Record<string, unknown>,
  diffs: string[] | null,
  id: string | null,
  failLabel: string
): ToolResult {
  const verified = diffs === null ? null : diffs.length === 0;
  const result = {
    written: true,
    verified,
    differences: diffs ?? ["could not re-read the record to verify"],
    id,
  };
  const done: ChangeCard = { ...card, confirmArgs: null, result };
  const body = { written: true, id, ...fields, verification: result, _card: done };
  if (diffs && diffs.length > 0) {
    return {
      content: [{ type: "text", text: `${failLabel}: ${diffs.join("; ")}\n${JSON.stringify(body, null, 2)}` }],
      isError: true,
    };
  }
  return ok(body);
}

// ------------------------------------------- existing-record guarded flow ---

export interface Snap {
  stamp: string | null;
  name: string | null;
  url: string | null;
  attrs: Record<string, unknown>;
  extraWarnings?: string[];
}

interface ExistingSpec {
  tool: string;
  args: Args;
  action: CardAction;
  entityType: string;
  id: string;
  read: () => Promise<Snap>;
  plan: (before: Snap, warnings: string[]) => { changes: CardChange[]; summary?: string; noop?: boolean };
  write: () => Promise<unknown>;
  /** Differences found after the write (empty = verified). Null = cannot verify. */
  verify: (before: Snap, after: Snap | null) => string[] | null;
  /** How a failed re-read is interpreted (delete expects it to fail). */
  verifyOnReadError?: () => string[] | null;
  fields?: Record<string, unknown>;
}

async function runExisting(spec: ExistingSpec): Promise<ToolResult> {
  const { args } = spec;
  const flag = readConfirm(args);
  if (flag.error) return fail(flag.error);
  const confirm = flag.confirm;
  const expected = typeof args["expected_updated_at"] === "string" ? (args["expected_updated_at"] as string) : undefined;
  if (confirm && expected === undefined) {
    return fail("confirm=true requires expected_updated_at: run the preview first and pass its updated_at as expected_updated_at; nothing was written");
  }

  const before = await spec.read();
  if (before.attrs["restricted"] === true) return fail(RESTRICTED_MESSAGE + " Nothing was written.");
  const warnings: string[] = [...(before.extraWarnings ?? [])];
  const plan = spec.plan(before, warnings);
  const confirmArgs: Args = { ...stripControl(args), confirm: true, expected_updated_at: before.stamp };
  const fields = { id: spec.id, record: before.name, updated_at: before.stamp, ...(spec.fields ?? {}) };

  if (!confirm) {
    if (before.stamp === null) warnings.push("The record reports no updated-at, so a guarded write cannot be offered for it.");
    if (plan.noop) warnings.push("Nothing would change.");
    const card = cardFor(
      spec.action, spec.entityType, before.name, before.url, plan.changes, warnings,
      before.stamp !== null && !plan.noop ? confirmArgs : null, plan.summary
    );
    return ok(
      previewBody(
        card,
        { ...fields, changes: plan.changes, summary: plan.summary ?? null, warnings, updated_at_note: "Pass this value back as expected_updated_at when calling with confirm=true." },
        "Nothing was written. Call again with the same arguments plus confirm=true and expected_updated_at set to updated_at above (required) to write."
      )
    );
  }

  if (before.stamp === null) return fail("the record reports no updated-at, so the write cannot be guarded; nothing was written");
  if (expected !== before.stamp) {
    return fail(`record updated-at is ${before.stamp}, not the expected ${expected}. Nothing was written; re-run the preview.`);
  }
  if (plan.noop) return fail("nothing would change; nothing was written");

  try {
    await spec.write();
  } catch (e) {
    let state: AfterRejection = "unreadable";
    let check: ActionCheck = "notMet";
    if (isClientRejection(e)) {
      try {
        const now = await spec.read();
        const wanted = new Map(plan.changes.map((c) => [c.field.replace(/_/g, "-"), c.after]));
        state = now.attrs["restricted"] === true
          ? "restricted"
          : attributeDifferences(before.attrs, now.attrs, (k, v) =>
              !wanted.has(k) ? "other" : fmtValue(v) === wanted.get(k) ? "applied" : "altered");
        // A delete that is still readable was not carried out; every other action has its own check.
        if (spec.action !== "delete" && state !== "restricted") {
          if (spec.verify(before, before)?.length) check = spec.verify(before, now)?.length === 0 ? "met" : "notMet";
          else check = "blind";
        }
      } catch { /* stays unreadable */ }
    }
    return writeError("write", e, describeAfterRejection(state, check));
  }

  let after: Snap | null = null;
  let diffs: string[] | null;
  try {
    after = await spec.read();
    diffs = spec.verify(before, after);
  } catch {
    diffs = spec.verifyOnReadError ? spec.verifyOnReadError() : null;
  }
  // The write may have renamed the record: report the name it has now, when the re-read gave one.
  const nameNow = after?.name ?? before.name;
  const card = cardFor(spec.action, spec.entityType, nameNow, before.url, plan.changes, warnings, null, plan.summary);
  return finish(card, { ...fields, record: nameNow, updated_at: after?.stamp ?? null, changes: plan.changes }, diffs, spec.id, "WRITE APPLIED BUT VERIFICATION FAILED");
}

export function snapOf(doc: RawDoc, nameKey = "name"): Snap {
  const r = res(doc);
  const attrs = r?.attributes ?? {};
  return { stamp: attrOf(r, "updated-at"), name: attrOf(r, nameKey), url: attrOf(r, "resource-url"), attrs };
}

export { runExisting };
export type { ExistingSpec };

// ------------------------------------------------------------ create flow ---

export interface CreateSpec {
  tool: string;
  args: Args;
  entityType: string;
  recordName: string | null;
  changes: CardChange[];
  warnings: string[];
  fields: Record<string, unknown>;
  tokenSecret: string | undefined;
  now: () => number;
  /** Runs on confirm after the token check. */
  create: () => Promise<
    { id: string | null; fields?: Record<string, unknown>; verify: () => Promise<string[] | null>; url?: string | null } | ToolResult
  >;
}

export async function runCreate(spec: CreateSpec): Promise<ToolResult> {
  const flag = readConfirm(spec.args);
  if (flag.error) return fail(flag.error);
  const confirm = flag.confirm;
  const key = tokenKey(spec.tokenSecret);
  const nowSeconds = Math.floor(spec.now() / 1000);
  if (confirm) {
    const refusal = checkToken(key, spec.tool, spec.args, nowSeconds);
    if (refusal) return fail(refusal);
  }
  if (!confirm) {
    const token = signToken(key, spec.tool, spec.args, nowSeconds);
    const confirmArgs: Args = { ...stripControl(spec.args), confirm: true, preview_token: token };
    const warnings = [...spec.warnings];
    const card = cardFor("create", spec.entityType, spec.recordName, null, spec.changes, warnings, confirmArgs);
    return ok(
      previewBody(
        card,
        { ...spec.fields, changes: spec.changes, warnings, preview_token: token },
        "Nothing was written. Call again with the same arguments plus confirm=true and preview_token to create."
      )
    );
  }
  const replay = consumePreviewToken(String(spec.args["preview_token"]), nowSeconds, PREVIEW_TOKEN_TTL_SECONDS);
  if (replay) return fail(replay);
  let made;
  try {
    made = await spec.create();
  } catch (e) {
    return writeError("create", e, REFUSED_CREATE_NOTE);
  }
  if ("content" in made) return made;
  let diffs: string[] | null;
  try {
    diffs = await made.verify();
  } catch {
    diffs = null;
  }
  const card = cardFor("create", spec.entityType, spec.recordName, made.url ?? null, spec.changes, spec.warnings, null);
  return finish(card, { ...spec.fields, ...(made.fields ?? {}), changes: spec.changes }, diffs, made.id, "CREATED BUT VERIFICATION FAILED");
}

// ================================================================ LOCATIONS ===

const LOCATION_FIELDS = ["name", "country_id", "region_id", "address_1", "address_2", "city", "postal_code", "phone", "fax", "notes", "primary"];
const kebab = (f: string) => f.replace(/_/g, "-");
const normStr = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v));

export async function createLocation(client: WriteClient, args: Args, tokenSecret?: string, now: () => number = Date.now): Promise<ToolResult> {
  const org = posInt(args["organization_id"]);
  if (!org || !args["name"]) return fail("organization_id and name are required");
  const attributes: Args = { name: args["name"] };
  for (const f of LOCATION_FIELDS.slice(1)) {
    const v = args[f];
    if (v !== undefined && v !== null) attributes[f] = v;
  }
  const warnings: string[] = [];
  // Preview-only extras: skipped on confirm to avoid redundant requests.
  if (!isConfirm(args)) try {
    const existing = await client.request<Record<string, unknown>>("/locations", {
      filter: { organizationId: org, name: String(args["name"]) },
      page: { size: 50, number: 1 },
    });
    const wanted = String(args["name"]).trim().toLowerCase();
    const dupes = existing.data.filter((l) => typeof l["name"] === "string" && (l["name"] as string).trim().toLowerCase() === wanted);
    if (dupes.length > 0) warnings.push(`${dupes.length} location(s) named "${String(args["name"])}" already exist in this organisation (ids ${dupes.map((d) => String(d["id"])).join(", ")}).`);
  } catch {
    warnings.push("The duplicate-name check could not be run.");
  }
  const changes = Object.entries(attributes).map(([k, v]) => change(k, null, v));
  return runCreate({
    tool: "create_location", args, entityType: "location", recordName: String(args["name"]), changes, warnings,
    fields: { organization_id: org, attributes }, tokenSecret, now,
    create: async () => {
      const created = await client.post<{ id?: string | number }>(`/organizations/${org}/relationships/locations`, { data: { type: "locations", attributes } });
      const id = created?.id !== undefined ? String(created.id) : null;
      return {
        id,
        fields: { location: created },
        verify: async () => {
          if (!id) return ["IT Glue returned no id for the new location"];
          const r = res(await client.getRaw(`/locations/${id}`));
          return LOCATION_FIELDS.filter((f) => f in attributes)
            .filter((f) => normStr(r?.attributes?.[kebab(f)]) !== normStr(attributes[f]))
            .map((f) => `${f}: expected ${JSON.stringify(attributes[f])} but found ${JSON.stringify(r?.attributes?.[kebab(f)] ?? null)}`);
        },
      };
    },
  });
}

export async function updateLocation(client: WriteClient, args: Args): Promise<ToolResult> {
  const org = posInt(args["organization_id"]);
  const id = posInt(args["id"]);
  if (!org || !id) return fail("organization_id and id are required");
  const attributes: Args = {};
  for (const f of LOCATION_FIELDS) {
    const v = args[f];
    if (v !== undefined && v !== null) attributes[f] = v;
  }
  if (Object.keys(attributes).length === 0) return fail("provide at least one field to update (e.g. phone, address_1, city)");
  return runExisting({
    tool: "update_location", args, action: "update", entityType: "location", id,
    read: async () => snapOf(await client.getRaw(`/locations/${id}`)),
    plan: (before) => {
      const changes = Object.keys(attributes)
        .map((f) => change(f, before.attrs[kebab(f)], attributes[f]))
        .filter((c) => normStr(c.before) !== normStr(c.after));
      return { changes, noop: changes.length === 0 };
    },
    write: () => client.patch(`/organizations/${org}/relationships/locations/${id}`, { data: { type: "locations", attributes } }),
    verify: (_b, after) =>
      after === null ? null : Object.keys(attributes)
        .filter((f) => normStr(after.attrs[kebab(f)]) !== normStr(attributes[f]))
        .map((f) => `${f}: expected ${JSON.stringify(attributes[f])} but found ${JSON.stringify(after.attrs[kebab(f)] ?? null)}`),
  });
}

// ================================================================ DOCUMENTS ===

const clip = (s: string, n = 400) => (s.length > n ? `${s.slice(0, n)}... (${s.length} characters)` : s);

/** Wraps create_document: preview/token handling; `doCreate` is the existing folder-prompt + create logic. */
export async function createDocumentGuarded(
  client: WriteClient,
  args: Args,
  tokenSecret: string | undefined,
  doCreate: () => Promise<{ doc: Record<string, unknown>; note?: string } | ToolResult>,
  now: () => number = Date.now
): Promise<ToolResult> {
  if (!args["organization_id"] || !args["name"]) return fail("organization_id and name are required");
  const org = String(args["organization_id"]);
  const content = typeof args["content"] === "string" ? (args["content"] as string) : "";
  const changes: CardChange[] = [change("name", null, args["name"]), change("organization_id", null, org)];
  if (args["document_folder_id"] !== undefined) changes.push(change("document_folder_id", null, args["document_folder_id"]));
  if (content) changes.push(change("content", null, clip(content)));
  const warnings: string[] = [];
  if (args["document_folder_id"] === undefined && args["skip_folder_prompt"] !== true) {
    warnings.push("No folder was given: on confirm the user is prompted to pick one (pass document_folder_id, or skip_folder_prompt=true for the organisation root).");
  }
  if (!isConfirm(args)) try {
    const r = await client.request<Record<string, unknown>>(`/organizations/${org}/relationships/documents`, {
      filter: { name: String(args["name"]) },
      page: { size: 50, number: 1 },
    });
    const wanted = String(args["name"]).trim().toLowerCase();
    const dupes = r.data.filter((d) => typeof d["name"] === "string" && (d["name"] as string).trim().toLowerCase() === wanted);
    if (dupes.length > 0) warnings.push(`${dupes.length} document(s) with this name already exist in the organisation (ids ${dupes.map((d) => String(d["id"])).join(", ")}).`);
  } catch {
    warnings.push("The duplicate-name check could not be run.");
  }
  return runCreate({
    tool: "create_document", args, entityType: "document", recordName: String(args["name"]),
    changes, warnings, fields: { organization_id: org, name: args["name"], content_length: content.length }, tokenSecret, now,
    create: async () => {
      const made = await doCreate();
      if ("content" in made) return made;
      const id = made.doc["id"] !== undefined ? String(made.doc["id"]) : null;
      return {
        id,
        fields: { document: made.doc, ...(made.note ? { note: made.note } : {}) },
        verify: async () => {
          if (!id) return ["IT Glue returned no id for the new document"];
          const name = attrOf(res(await client.getRaw(`/documents/${id}`)), "name");
          return name !== String(args["name"]) ? [`name: expected ${JSON.stringify(args["name"])} but found ${JSON.stringify(name)}`] : [];
        },
      };
    },
  });
}

export async function publishDocument(client: WriteClient, args: Args): Promise<ToolResult> {
  const id = posInt(args["document_id"]);
  if (!id) return fail("document_id is required");
  return runExisting({
    tool: "publish_document", args, action: "publish", entityType: "document", id,
    read: async () => snapOf(await client.getRaw(`/documents/${id}`)),
    plan: (b, w) => {
      const pub = b.attrs["published"];
      if (pub === true) w.push("The document already reports published=true.");
      return { changes: [], summary: `Publish document "${b.name ?? id}" (currently published: ${pub === true ? "yes" : pub === false ? "no" : "unknown"}). This makes section changes visible.` };
    },
    write: () => client.patch(`/documents/${id}/publish`),
    verify: (_b, a) => (a === null || a.attrs["published"] === undefined ? null : a.attrs["published"] === true ? [] : ["published is not true after the write"]),
  });
}

export async function archiveDocument(client: WriteClient, args: Args, archive: boolean): Promise<ToolResult> {
  const id = posInt(args["document_id"]);
  if (!id) return fail("document_id is required");
  return runExisting({
    tool: archive ? "archive_document" : "unarchive_document", args,
    action: archive ? "archive" : "unarchive", entityType: "document", id,
    read: async () => snapOf(await client.getRaw(`/documents/${id}`)),
    plan: (b, w) => {
      const cur = b.attrs["archived"] === true;
      if (cur === archive) w.push(`The document is already ${archive ? "archived" : "not archived"}.`);
      return { changes: [], summary: `${archive ? "Archive" : "Unarchive"} document "${b.name ?? id}" (currently ${cur ? "archived" : "not archived"}).` };
    },
    write: () => client.patch(`/documents/${id}`, { data: { type: "documents", attributes: { archived: archive } } }),
    verify: (_b, a) => (a === null ? null : (a.attrs["archived"] === true) === archive ? [] : [`archived is ${String(a.attrs["archived"])} after the write, expected ${archive}`]),
  });
}

// ---- configurations (archive / unarchive) ----

export async function archiveConfiguration(client: WriteClient, args: Args, archive: boolean): Promise<ToolResult> {
  const id = posInt(args["configuration_id"]);
  if (!id) return fail("configuration_id is required");
  return runExisting({
    tool: archive ? "archive_configuration" : "unarchive_configuration", args,
    action: archive ? "archive" : "unarchive", entityType: "configuration", id,
    read: async () => {
      const { doc, includeUsed } = await readConfigurationRaw(client, id);
      const s = snapOf(doc);
      const sync = detectConfigSync(doc, includeUsed);
      if (sync.synced !== false) {
        s.extraWarnings = [
          sync.synced === true
            ? `Synced from ${sync.sources.join(", ") || "an integration"}: the next sync may undo this; tidy up the source system first.`
            : "Sync status could not be determined; a PSA/RMM sync may undo this.",
        ];
      }
      return s;
    },
    plan: (b, w) => {
      const cur = b.attrs["archived"] === true;
      if (cur === archive) w.push(`The configuration is already ${archive ? "archived" : "not archived"}.`);
      return { changes: [], summary: `${archive ? "Archive" : "Unarchive"} configuration "${b.name ?? id}" (currently ${cur ? "archived" : "not archived"}).` };
    },
    write: () => client.patch(`/configurations/${id}`, { data: { type: "configurations", attributes: { archived: archive } } }),
    verify: (_b, a) => (a === null ? null : (a.attrs["archived"] === true) === archive ? [] : [`archived is ${String(a.attrs["archived"])} after the write, expected ${archive}`]),
  });
}

// ================================================================= SECTIONS ===

const SECTION_TYPES: Record<string, string> = { heading: "Document::Heading", text: "Document::Text" };

// IT Glue rewrites section HTML on save (attribute order, self-closing tags,
// entities, whitespace), so an exact string compare reported a successful write
// as "WRITE APPLIED BUT VERIFICATION FAILED". The write is treated as verified
// when the markup matches exactly or the visible text matches once tags are
// removed and whitespace is collapsed.
const ENTITIES: Record<string, string> = { "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&#x27;": "'" };
export function sectionText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&(nbsp|amp|lt|gt|quot|#39|#x27);/g, (m) => ENTITIES[m] ?? m)
    .replace(/\s+/g, " ")
    .trim();
}
export function sameSectionContent(stored: string, sent: string): boolean {
  return stored.trim() === sent.trim() || sectionText(stored) === sectionText(sent);
}

// IT Glue does not move a section's updated-at when its content is PATCHed, so
// updated-at alone cannot tell a stale preview from a current one: a second
// confirm with the same arguments would overwrite whatever was written in
// between. The guard value for a section is therefore a hash of what the write
// would change (content and kind) together with updated-at, and is returned in
// the updated_at field as an opaque version stamp. Position is left out so that
// adding or removing OTHER sections does not invalidate a preview.
export function sectionStamp(r: RawResource | undefined): string | null {
  if (!r) return null;
  const a = r.attributes ?? {};
  const h = createHash("sha256")
    .update(JSON.stringify({ u: a["updated-at"] ?? null, c: a["content"] ?? null, t: a["resource-type"] ?? null }))
    .digest("hex");
  return `sha256:${h.slice(0, 32)}`;
}

const SECTION_STAMP_NOTE =
  "For document sections, updated_at is a version stamp (a hash of the section's content and IT Glue's updated-at), because IT Glue does not change a section's updated-at when its content is edited. Pass it back unchanged as expected_updated_at.";

function sectionSnap(doc: RawDoc): Snap {
  const r = res(doc);
  const attrs = r?.attributes ?? {};
  const kind = attrOf(r, "resource-type") ?? "section";
  return { stamp: sectionStamp(r), name: `${kind} ${r?.id ?? ""}`.trim(), url: null, attrs };
}

export async function createDocumentSection(client: WriteClient, args: Args, tokenSecret?: string, now: () => number = Date.now): Promise<ToolResult> {
  const docId = posInt(args["document_id"]);
  if (!docId || !args["section_type"] || !args["content"]) return fail("document_id, section_type, and content are required");
  const apiType = SECTION_TYPES[String(args["section_type"])];
  if (!apiType) return fail("section_type must be 'heading' or 'text'");
  const sectionParent = await parentGate(client, `/documents/${docId}`);
  if (sectionParent) return sectionParent;
  const content = String(args["content"]);
  let docName: string | null = null;
  const warnings: string[] = [];
  if (!isConfirm(args)) try {
    docName = attrOf(res(await client.getRaw(`/documents/${docId}`)), "name");
  } catch {
    warnings.push("The parent document could not be read.");
  }
  warnings.push("Call publish_document afterwards to make the change visible.");
  const changes = [change("section_type", null, apiType), change("content", null, clip(content))];
  return runCreate({
    tool: "create_document_section", args, entityType: "document section", recordName: docName, changes, warnings,
    fields: { document_id: docId, document: docName, section_type: apiType, content_length: content.length }, tokenSecret, now,
    create: async () => {
      // IT Glue stores the section kind in the `resource_type` ATTRIBUTE (verified live 2026-04-23).
      const created = await client.post<{ id?: string | number }>(`/documents/${docId}/relationships/sections`, {
        data: { type: "document-sections", attributes: { resource_type: apiType, content } },
      });
      const id = created?.id !== undefined ? String(created.id) : null;
      return {
        id,
        fields: { section: created },
        verify: async () => {
          if (!id) return ["IT Glue returned no id for the new section"];
          const list = await client.getRaw(`/documents/${docId}/relationships/sections`);
          const items = Array.isArray(list.data) ? list.data : [list.data];
          const hit = items.find((s) => String(s.id) === id);
          if (!hit) return [`section ${id} not found in the document after the write`];
          const got = attrOf(hit, "content");
          return got !== null && !sameSectionContent(got, content) ? ["content differs after the write"] : [];
        },
      };
    },
  });
}

export async function updateDocumentSection(client: WriteClient, args: Args): Promise<ToolResult> {
  const docId = posInt(args["document_id"]);
  const secId = posInt(args["section_id"]);
  if (!docId || !secId || !args["content"]) return fail("document_id, section_id, and content are required");
  const content = String(args["content"]);
  const path = `/documents/${docId}/relationships/sections/${secId}`;
  const updParent = await parentGate(client, `/documents/${docId}`);
  if (updParent) return updParent;
  return runExisting({
    tool: "update_document_section", args, action: "update", entityType: "document section", id: secId,
    read: async () => sectionSnap(await client.getRaw(path)),
    plan: (b, w) => {
      w.push("Call publish_document afterwards to make the change visible.", SECTION_STAMP_NOTE);
      const cur = typeof b.attrs["content"] === "string" ? (b.attrs["content"] as string) : null;
      return { changes: [change("content", cur === null ? null : clip(cur), clip(content))], noop: cur !== null && cur === content };
    },
    write: () => client.patch(path, { data: { type: "document-sections", attributes: { content } } }),
    verify: (_b, a) => (a === null ? null : sameSectionContent(String(a.attrs["content"] ?? ""), content) ? [] : ["content differs after the write"]),
    fields: { document_id: docId },
  });
}

export async function deleteDocumentSection(client: WriteClient, args: Args): Promise<ToolResult> {
  const docId = posInt(args["document_id"]);
  const secId = posInt(args["section_id"]);
  if (!docId || !secId) return fail("document_id and section_id are required");
  const path = `/documents/${docId}/relationships/sections/${secId}`;
  const delParent = await parentGate(client, `/documents/${docId}`);
  if (delParent) return delParent;
  return runExisting({
    tool: "delete_document_section", args, action: "delete", entityType: "document section", id: secId,
    read: async () => sectionSnap(await client.getRaw(path)),
    plan: (b, w) => {
      w.push("IRREVERSIBLE: a deleted section cannot be restored.", "Call publish_document afterwards to make the change visible.", SECTION_STAMP_NOTE);
      const c = typeof b.attrs["content"] === "string" ? (b.attrs["content"] as string) : "";
      return { changes: [], summary: `Delete ${b.name ?? `section ${secId}`} from document ${docId}: ${clip(c.replace(/\s+/g, " "), 120) || "(empty)"}` };
    },
    write: () => client.delete(path),
    verify: () => [`section ${secId} still exists after the delete`],
    verifyOnReadError: () => [],
    fields: { document_id: docId },
  });
}

// ============================================================== ATTACHMENTS ===

export async function createAttachment(
  client: WriteClient, args: Args, allowedTypes: readonly string[], stripPrefix: (s: string) => string,
  tokenSecret?: string, now: () => number = Date.now
): Promise<ToolResult> {
  if (!args["resource_type"] || !args["resource_id"] || !args["file_name"] || !args["content"]) {
    return fail("resource_type, resource_id, file_name, and content are required");
  }
  const rtype = String(args["resource_type"]);
  if (!allowedTypes.includes(rtype)) return fail(`resource_type must be one of ${allowedTypes.join(", ")}`);
  const rid = posInt(args["resource_id"]);
  if (!rid) return fail("resource_id must be a positive integer");
  const attParent = await parentGate(client, `/${rtype}/${rid}`);
  if (attParent) return attParent;
  const b64 = stripPrefix(String(args["content"]));
  const bytes = Math.floor((b64.length * 3) / 4);
  let target: string | null = null;
  if (!isConfirm(args)) try {
    target = attrOf(res(await client.getRaw(`/${rtype}/${rid}`)), "name");
  } catch {
    /* best effort */
  }
  const changes = [
    change("file_name", null, args["file_name"]),
    change("size", null, `${bytes} bytes (approx)`),
    change("attach_to", null, `${rtype} ${rid}${target ? ` (${target})` : ""}`),
  ];
  return runCreate({
    tool: "create_attachment", args, entityType: "attachment", recordName: String(args["file_name"]), changes, warnings: [],
    fields: { resource_type: rtype, resource_id: rid, file_name: args["file_name"], approx_bytes: bytes }, tokenSecret, now,
    create: async () => {
      const created = await client.post<{ id?: string | number }>(`/${rtype}/${rid}/relationships/attachments`, {
        data: { type: "attachments", attributes: { attachment: { content: b64, file_name: args["file_name"] } } },
      });
      const id = created?.id !== undefined ? String(created.id) : null;
      return {
        id,
        fields: { attachment: created },
        verify: async () => {
          if (!id) return ["IT Glue returned no id for the new attachment"];
          const list = await client.getRaw(`/${rtype}/${rid}/relationships/attachments`);
          const items = Array.isArray(list.data) ? list.data : [list.data];
          return items.some((a) => String(a.id) === id) ? [] : [`attachment ${id} not listed on the record after the write`];
        },
      };
    },
  });
}
