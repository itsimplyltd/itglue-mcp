/**
 * create_flexible_asset: guarded creation of IT Glue flexible assets.
 *
 * Mirrors update_flexible_asset (same type gate, same field definitions, same
 * writable kinds, same value normalisation and verification) and adds a
 * preview token, a required-field check and a duplicate-title guard.
 */
import { BLOCKED_VALUES_ENV, blockedValueProblem } from "./blocked-values.js";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  FA_ALLOWED_KINDS,
  checkSelectOption,
  unvalidatedSelect,
  unvalidatedSelectOutput,
  fail,
  idOf,
  isPlainObject,
  norm,
  ok,
  readFields,
  snapshot,
  validateValue,
  type FieldDef,
  type RawClient,
  type RawDoc,
  type ToolResult,
} from "./flexible-asset-update.js";
import { readConfirm } from "./confirm-flag.js";
import { REFUSED_CREATE_NOTE } from "./rejected-write.js";
import { consumePreviewToken } from "./token-replay.js";
import { cardFor, change as cardChange, doneCard } from "./write-card.js";

const NEVER_SET_KINDS = ["Password", "Tag", "Upload"];
const DUPLICATE_PAGE_SIZE = 1000;
const DUPLICATE_MAX_PAGES = 20;

/** Preview tokens expire after this many seconds. */
export const PREVIEW_TOKEN_TTL_SECONDS = 600;
/** Tolerated clock skew for a token that looks issued in the future. */
const TOKEN_SKEW_SECONDS = 30;
const MIN_SECRET_LENGTH = 32;

/**
 * Fallback HMAC key: 32 random bytes generated once per process. Tokens signed
 * with it do not survive a restart (or work across replicas), which is
 * acceptable: the caller simply runs the preview again. Set
 * ITGLUE_FA_TOKEN_SECRET (at least 32 characters) to make tokens stable.
 */
const PROCESS_SECRET = randomBytes(32);

export function tokenKey(secretEnv: string | undefined): Buffer {
  const s = (secretEnv ?? "").trim();
  return s.length >= MIN_SECRET_LENGTH ? Buffer.from(s, "utf8") : PROCESS_SECRET;
}

/**
 * Token = `<issued_at_unix>.<hex hmac-sha256>` over the canonical JSON of the
 * arguments plus issued_at. NOTE: the server receives no caller identity, so
 * the token is not bound to a caller; it proves "a preview with these exact
 * arguments was issued by this server recently", not who ran it.
 */
function signToken(
  key: Buffer,
  organizationId: string,
  typeId: string,
  traits: Record<string, unknown>,
  allowDuplicate: boolean,
  issuedAt: number
): string {
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(traits).sort()) sorted[k] = traits[k];
  const canonical = JSON.stringify({
    organization_id: organizationId,
    flexible_asset_type_id: typeId,
    traits: sorted,
    allow_duplicate: allowDuplicate,
    issued_at: issuedAt,
  });
  return `${issuedAt}.${createHmac("sha256", key).update(canonical).digest("hex")}`;
}

/** Returns a refusal reason, or null when the token is valid for these arguments. */
function checkToken(
  key: Buffer,
  supplied: string | undefined,
  nowSeconds: number,
  organizationId: string,
  typeId: string,
  traits: Record<string, unknown>,
  allowDuplicate: boolean
): string | null {
  const m = typeof supplied === "string" ? /^(\d{1,12})\.([0-9a-f]{64})$/.exec(supplied) : null;
  if (!m) {
    return "confirm=true requires the preview_token of an identical preview: run the preview first and pass its preview_token; nothing was written";
  }
  const issuedAt = Number(m[1]);
  if (issuedAt > nowSeconds + TOKEN_SKEW_SECONDS) {
    return "the preview_token is dated in the future and is refused; run the preview again; nothing was written";
  }
  if (nowSeconds - issuedAt > PREVIEW_TOKEN_TTL_SECONDS) {
    return `the preview_token has expired (valid for ${PREVIEW_TOKEN_TTL_SECONDS} seconds): run the preview again; nothing was written`;
  }
  const expected = Buffer.from(signToken(key, organizationId, typeId, traits, allowDuplicate, issuedAt));
  const got = Buffer.from(supplied as string);
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) {
    return "the preview_token does not match these arguments (or was not issued by this server): run the preview first and pass its preview_token; nothing was written";
  }
  return null;
}

function titleKey(s: string): string {
  return s.trim().toLowerCase();
}

/** Existing records in this organisation + type whose title equals the wanted one. */
async function findDuplicates(
  client: RawClient,
  organizationId: string,
  typeId: string,
  title: FieldDef,
  wanted: string
): Promise<string[]> {
  const matches: string[] = [];
  for (let page = 1; page <= DUPLICATE_MAX_PAGES; page++) {
    const doc: RawDoc = await client.getRaw("/flexible_assets", {
      filter: { flexibleAssetTypeId: typeId, organizationId },
      page: { size: DUPLICATE_PAGE_SIZE, number: page },
    });
    const list = Array.isArray(doc.data) ? doc.data : [doc.data];
    for (const r of list) {
      const traits = r.attributes?.["traits"];
      const v = isPlainObject(traits) ? traits[title.nameKey] : undefined;
      if (typeof v === "string" && titleKey(v) === wanted) matches.push(String(r.id));
    }
    if (list.length < DUPLICATE_PAGE_SIZE) return matches;
  }
  throw new Error(`the duplicate check stopped after ${DUPLICATE_MAX_PAGES} pages; too many records to check safely`);
}

export async function createFlexibleAsset(
  client: RawClient,
  args: Record<string, unknown> | undefined,
  writableTypeIdsEnv: string | undefined,
  createOrgIdsEnv?: string | undefined,
  tokenSecretEnv?: string | undefined,
  now: () => number = Date.now
): Promise<ToolResult> {
  const orgStr = String(args?.["organization_id"] ?? "");
  if (!/^[1-9]\d*$/.test(orgStr)) return fail("organization_id must be a positive integer");
  const typeStr = String(args?.["flexible_asset_type_id"] ?? "");
  if (!/^[1-9]\d*$/.test(typeStr)) return fail("flexible_asset_type_id must be a positive integer");
  const requested = args?.["traits"];
  if (!isPlainObject(requested) || Object.keys(requested).length === 0) {
    return fail("traits must be a non-empty object of trait name-key -> value");
  }
  const flag = readConfirm(args);
  if (flag.error) return fail(flag.error);
  const confirm = flag.confirm;
  const allowDuplicate = args?.["allow_duplicate"] === true;
  const suppliedToken = typeof args?.["preview_token"] === "string" ? (args["preview_token"] as string) : undefined;

  // 1. Type gate (empty/unset = refuse everything).
  const allowedTypes = (writableTypeIdsEnv ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!allowedTypes.includes(typeStr)) {
    return fail(
      `flexible asset type ${typeStr} is not enabled for writes (ITGLUE_FA_WRITABLE_TYPE_IDS). Nothing was written.`
    );
  }

  // 1b. Organisation gate, create only (unset/empty = refuse everywhere).
  const allowedOrgs = (createOrgIdsEnv ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!allowedOrgs.includes(orgStr)) {
    return fail(
      `organisation ${orgStr} is not enabled for creating flexible assets (ITGLUE_FA_CREATE_ORG_IDS). Nothing was written.`
    );
  }

  // The token is verified (signature, expiry, skew) before any network call.
  const key = tokenKey(tokenSecretEnv);
  const nowSeconds = Math.floor(now() / 1000);
  if (confirm) {
    const refusal = checkToken(key, suppliedToken, nowSeconds, orgStr, typeStr, requested, allowDuplicate);
    if (refusal) return fail(refusal);
  }
  const token = signToken(key, orgStr, typeStr, requested, allowDuplicate, nowSeconds);

  // 2. Field definitions and validation.
  const fields = await readFields(client, typeStr);
  const byKey = new Map(fields.map((f) => [f.nameKey, f]));

  const unvalidated: string[] = [];
  for (const [key, value] of Object.entries(requested)) {
    const f = byKey.get(key);
    if (!f) return fail(`"${key}" is not a field of this asset type. Use the kebab-case name-key. Nothing was written.`);
    if (NEVER_SET_KINDS.includes(f.kind)) {
      return fail(`field "${key}" is a ${f.kind} field; ${f.kind} traits can never be supplied by this tool. Nothing was written.`);
    }
    if (!(FA_ALLOWED_KINDS as readonly string[]).includes(f.kind)) {
      return fail(
        `field "${key}" has kind ${f.kind}, which this tool does not write (allowed: ${FA_ALLOWED_KINDS.join(", ")}). Nothing was written.`
      );
    }
    if (value === null || value === undefined) return fail(`"${key}" is null; omit a field you do not want to set. Nothing was written.`);
    const problem = validateValue(f, value) ?? checkSelectOption(f, value);
    if (problem) return fail(`${problem}. Nothing was written.`);
    if (unvalidatedSelect(f, value)) unvalidated.push(key);
  }

  const blocked = blockedValueProblem(process.env[BLOCKED_VALUES_ENV], typeStr, byKey.keys(), requested);
  if (blocked) return fail(`${blocked}. Nothing was written.`);

  for (const f of fields) {
    if (!f.required) continue;
    if (NEVER_SET_KINDS.includes(f.kind)) {
      return fail(
        `required field "${f.nameKey}" is a ${f.kind} field, which this tool cannot set; this asset type cannot be created with it. Nothing was written.`
      );
    }
    const v = requested[f.nameKey];
    if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) {
      return fail(`required field "${f.nameKey}" was not supplied. Nothing was written.`);
    }
  }

  // 3. Body: supplied traits, plus unsupplied checkboxes as explicit false.
  const sent: Record<string, unknown> = { ...requested };
  for (const f of fields) {
    if (f.kind === "Checkbox" && !(f.nameKey in sent)) sent[f.nameKey] = false;
  }

  // 4. Duplicate guard.
  const titleField = fields.find((f) => f.useForTitle);
  let duplicate: { checked: boolean; note?: string; matchingIds?: string[] };
  if (!titleField) {
    duplicate = { checked: false, note: "This asset type has no use-for-title field, so no duplicate check was possible." };
  } else {
    const wantedRaw = sent[titleField.nameKey];
    if (typeof wantedRaw !== "string" || wantedRaw.trim() === "") {
      duplicate = { checked: false, note: `The title field "${titleField.nameKey}" was not supplied, so no duplicate check was possible.` };
    } else {
      let ids: string[];
      try {
        ids = await findDuplicates(client, orgStr, typeStr, titleField, titleKey(wantedRaw));
      } catch (e) {
        return fail(`could not run the duplicate check: ${e instanceof Error ? e.message : String(e)}. Nothing was written.`);
      }
      duplicate = { checked: true, matchingIds: ids };
    }
  }
  const dupIds = duplicate.matchingIds ?? [];
  const isDuplicate = dupIds.length > 0;

  const cardChanges = Object.entries(sent).map(([k, v]) => cardChange(k, null, v));
  const cardWarnings: string[] = [];
  if (isDuplicate) cardWarnings.push(`${dupIds.length} existing record(s) in this organisation already have this title (ids ${dupIds.join(", ")}).`);
  const unv = unvalidatedSelectOutput(unvalidated).warning;
  if (unv) cardWarnings.push(unv);
  const titleVal = titleField && typeof sent[titleField.nameKey] === "string" ? (sent[titleField.nameKey] as string) : null;
  const makeCard = (args2: Record<string, unknown> | null, url: string | null) =>
    cardFor("create", "flexible asset", titleVal, url, cardChanges, cardWarnings, args2);

  // 5. Preview.
  if (!confirm) {
    return ok({
      preview: true,
      written: false,
      organization_id: orgStr,
      flexible_asset_type_id: typeStr,
      traits: sent,
      duplicateCheck: duplicate,
      duplicateWarning: isDuplicate
        ? `${dupIds.length} existing record(s) in this organisation already have this title (ids ${dupIds.join(", ")}). Confirm will be refused unless allow_duplicate=true (a different allow_duplicate gives a different preview_token).`
        : null,
      preview_token: token,
      ...unvalidatedSelectOutput(unvalidated),
      note: "Nothing was written. Call again with the same arguments plus confirm=true and preview_token to create.",
      _card: makeCard(
        { organization_id: args?.["organization_id"], flexible_asset_type_id: args?.["flexible_asset_type_id"], traits: requested, ...(allowDuplicate ? { allow_duplicate: true } : {}), confirm: true, preview_token: token },
        null
      ),
    });
  }

  // 6. Confirm.
  if (isDuplicate && !allowDuplicate) {
    return fail(
      `a record with the same title already exists in this organisation (ids ${dupIds.join(", ")}). Nothing was written; pass allow_duplicate=true (and re-run the preview) to create it anyway.`
    );
  }
  const replay = consumePreviewToken(String(suppliedToken), nowSeconds, PREVIEW_TOKEN_TTL_SECONDS);
  if (replay) return fail(replay);
  let createdId: string;
  try {
    const created = await client.post<{ id?: string | number }>("/flexible_assets", {
      data: {
        type: "flexible-assets",
        attributes: {
          "organization-id": Number(orgStr),
          "flexible-asset-type-id": Number(typeStr),
          traits: sent,
        },
      },
    });
    const id = idOf(created?.id);
    if (id === null) return fail("IT Glue accepted the create but returned no usable id; check IT Glue for the new record before retrying.");
    createdId = String(id);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const rejected = /\(4\d\d\)/.test(msg);
    return fail(
      `IT Glue rejected the create: ${msg}. ${rejected ? REFUSED_CREATE_NOTE : "The outcome is unknown; search for the record before retrying."}`
    );
  }

  // 7. Verify with a raw read of the new record.
  let diffs: string[] = [];
  let url: string | null = null;
  try {
    const doc = await client.getRaw(`/flexible_assets/${createdId}`);
    const res = Array.isArray(doc.data) ? doc.data[0] : doc.data;
    const resUrl = res?.attributes?.["resource-url"];
    url = typeof resUrl === "string" ? resUrl : null;
    const after = snapshot(doc);
    if (after.typeId !== typeStr) diffs.push(`flexible-asset-type-id: expected ${typeStr} but found ${after.typeId}`);
    const orgAttr = res?.attributes?.["organization-id"];
    if (orgAttr !== undefined && String(orgAttr) !== orgStr) diffs.push(`organization-id: expected ${orgStr} but found ${String(orgAttr)}`);
    for (const [k, want] of Object.entries(sent)) {
      const f = byKey.get(k) as FieldDef;
      const got = after.traits[k];
      if (JSON.stringify(norm(f.kind, got)) !== JSON.stringify(norm(f.kind, want))) {
        diffs.push(`${k}: expected ${JSON.stringify(want)} but found ${JSON.stringify(got ?? null)}`);
      }
    }
  } catch (e) {
    diffs = [`could not re-read the new record: ${e instanceof Error ? e.message : String(e)}`];
  }
  const verification = { verified: diffs.length === 0, differences: diffs };
  const doneC = doneCard(makeCard(null, url), { written: true, verified: diffs.length === 0, differences: diffs, id: createdId });
  if (diffs.length > 0) {
    return {
      content: [
        {
          type: "text",
          text: `CREATED BUT VERIFICATION FAILED (new asset id ${createdId}): ${diffs.join("; ")}\n${JSON.stringify({ id: createdId, url, verification, ...unvalidatedSelectOutput(unvalidated), _card: doneC }, null, 2)}`,
        },
      ],
      isError: true,
    };
  }
  return ok({ written: true, id: createdId, url, organization_id: orgStr, flexible_asset_type_id: typeStr, traits: sent, verification, ...unvalidatedSelectOutput(unvalidated), _card: doneC });
}
