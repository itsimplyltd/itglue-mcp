/**
 * create_flexible_asset: guarded creation of IT Glue flexible assets.
 *
 * Mirrors update_flexible_asset (same type gate, same field definitions, same
 * writable kinds, same value normalisation and verification) and adds a
 * preview token, a required-field check and a duplicate-title guard. Tag fields
 * are set only through `links`, with the same target checks as update_asset_links, except the
 * Domains field, which is set through `domains` with the same checks as update_asset_domains.
 */
import { BLOCKED_VALUES_ENV, blockedValueProblem } from "./blocked-values.js";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { checkLinkTargets, linkDecision, linkSettingsProblem, readIds, type LinkDecision, type LinkSettings } from "./asset-links.js";
import { DOMAIN_TYPES_ENV, domainField, isDomainType, readNames, resolveDomains } from "./domains.js";
import {
  FA_ALLOWED_KINDS,
  checkSelectOption,
  unvalidatedSelect,
  unvalidatedSelectOutput,
  fail,
  freeTextWarnings,
  idOf,
  isPlainObject,
  isWritableType,
  norm,
  ok,
  readFields,
  snapshot,
  tagReadToWrite,
  validateValue,
  type FieldDef,
  type RawClient,
  type RawDoc,
  type ToolResult,
} from "./flexible-asset-update.js";
import { readConfirm } from "./confirm-flag.js";
import { REFUSED_CREATE_NOTE } from "./rejected-write.js";
import { rawDocIsRestricted } from "./restricted.js";
import { consumePreviewToken } from "./token-replay.js";
import { cardFor, change as cardChange, doneCard } from "./write-card.js";

/** A required field of one of these kinds means the type cannot be created at all. */
const NEVER_SET_KINDS = ["Password", "Upload"];
export const CREATE_CLIENT_TYPES_ENV = "ITGLUE_FA_CREATE_CLIENT_TYPES";
const CLIENT_TYPE_ENTRY = /^([1-9]\d*):(all|[1-9]\d*(?:\|[1-9]\d*)*)$/;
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

/** Type id to the organisations it may also be created in; null when any entry cannot be read. */
export function parseCreateClientTypes(setting: string | undefined): Map<string, string[] | "all"> | null {
  const out = new Map<string, string[] | "all">();
  for (const entry of (setting ?? "").split(";").map((s) => s.trim()).filter(Boolean)) {
    const m = CLIENT_TYPE_ENTRY.exec(entry);
    if (!m || out.has(m[1])) return null;
    out.set(m[1], m[2] === "all" ? "all" : m[2].split("|"));
  }
  return out;
}

/** The `links` argument as field name-key -> ids, or why it is refused. No value is ever echoed. */
function readLinks(v: unknown): Map<string, string[]> | string {
  const out = new Map<string, string[]>();
  if (v === undefined || v === null) return out;
  const shape = "links must be an object of Tag field name_key -> list of record ids";
  if (!isPlainObject(v)) return shape;
  for (const [key, value] of Object.entries(v)) {
    if (!/^[a-z0-9-]+$/.test(key)) return shape;
    const ids = readIds(value, `links.${key}`);
    if (typeof ids === "string") return ids;
    if (ids.length === 0) return `links.${key} must hold at least one record id; omit a field you do not want to link`;
    if (ids.length !== (value as unknown[]).length) return `links.${key} names a record id more than once`;
    out.set(key, ids);
  }
  return out;
}

/** Order-independent form of the links, for the token. */
function canonicalLinks(links: Map<string, string[]>): [string, string[]][] {
  return [...links.keys()].sort().map((k) => [k, [...(links.get(k) as string[])].sort()]);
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
  links: Map<string, string[]>,
  domains: string[],
  issuedAt: number
): string {
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(traits).sort()) sorted[k] = traits[k];
  const canonical = JSON.stringify({
    organization_id: organizationId,
    flexible_asset_type_id: typeId,
    traits: sorted,
    allow_duplicate: allowDuplicate,
    ...(links.size > 0 ? { links: canonicalLinks(links) } : {}),
    ...(domains.length > 0 ? { domains: [...domains].sort() } : {}),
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
  allowDuplicate: boolean,
  links: Map<string, string[]>,
  domains: string[]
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
  const expected = Buffer.from(signToken(key, organizationId, typeId, traits, allowDuplicate, links, domains, issuedAt));
  const got = Buffer.from(supplied as string);
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) {
    return "the preview_token does not match these arguments (or was not issued by this server): run the preview first and pass its preview_token; nothing was written";
  }
  return null;
}

function titleKey(s: string): string {
  return s.trim().toLowerCase();
}

/**
 * Existing records in this organisation + type compared with the wanted title fields.
 * matches: every one equal. near: every one filled in on the record is equal, but at least one is blank there.
 */
async function findDuplicates(
  client: RawClient,
  organizationId: string,
  typeId: string,
  wanted: [string, string][]
): Promise<{ matches: string[]; near: string[] }> {
  const matches: string[] = [];
  const near: string[] = [];
  for (let page = 1; page <= DUPLICATE_MAX_PAGES; page++) {
    const doc: RawDoc = await client.getRaw("/flexible_assets", {
      filter: { flexibleAssetTypeId: typeId, organizationId },
      page: { size: DUPLICATE_PAGE_SIZE, number: page },
    });
    const list = Array.isArray(doc.data) ? doc.data : [doc.data];
    for (const r of list) {
      const traits = r.attributes?.["traits"];
      const found = wanted.map(([key, want]) => {
        const v = isPlainObject(traits) ? traits[key] : undefined;
        if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) return "blank";
        return typeof v === "string" && titleKey(v) === want ? "same" : "different";
      });
      if (found.includes("different") || !found.includes("same")) continue;
      (found.includes("blank") ? near : matches).push(String(r.id));
    }
    if (list.length < DUPLICATE_PAGE_SIZE) return { matches, near };
  }
  throw new Error(`the duplicate check stopped after ${DUPLICATE_MAX_PAGES} pages; too many records to check safely`);
}

export async function createFlexibleAsset(
  client: RawClient,
  args: Record<string, unknown> | undefined,
  linkSettings: LinkSettings,
  createOrgIdsEnv?: string | undefined,
  tokenSecretEnv?: string | undefined,
  clientTypesEnv?: string | undefined,
  now: () => number = Date.now,
  domainTypesEnv: string | undefined = process.env[DOMAIN_TYPES_ENV]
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

  const links = readLinks(args?.["links"]);
  if (typeof links === "string") return fail(`${links}. Nothing was written.`);

  const domains = readNames(args?.["domains"], "domains");
  if (typeof domains === "string") return fail(`${domains}. Nothing was written.`);

  // 1. Type gate (empty/unset = refuse everything).
  if (!isWritableType(linkSettings.writableTypeIds, typeStr)) {
    return fail(
      `flexible asset type ${typeStr} is not enabled for writes (ITGLUE_FA_WRITABLE_TYPE_IDS). Nothing was written.`
    );
  }

  // 1b. Organisation gate, create only: the organisation is listed for every writable type, or
  // this type is opened for it. Neither setting = refuse everywhere.
  const allowedOrgs = (createOrgIdsEnv ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!allowedOrgs.includes(orgStr)) {
    const clientTypes = parseCreateClientTypes(clientTypesEnv);
    const orgs = clientTypes?.get(typeStr);
    if (orgs !== "all" && !orgs?.includes(orgStr)) {
      const malformed = clientTypes === null ? ` ${CREATE_CLIENT_TYPES_ENV} on this server is malformed, so it grants nothing until it is fixed.` : "";
      return fail(
        `organisation ${orgStr} is not enabled for creating flexible assets of type ${typeStr} (ITGLUE_FA_CREATE_ORG_IDS, ${CREATE_CLIENT_TYPES_ENV}).${malformed} Nothing was written.`
      );
    }
  }

  const linkProblem = links.size > 0 ? linkSettingsProblem(linkSettings) : null;
  if (linkProblem) return fail(`${linkProblem}. Nothing was written.`);

  if (domains.length > 0 && !isDomainType(domainTypesEnv, typeStr)) {
    return fail(`flexible asset type ${typeStr} is not opened for domain links on this server (${DOMAIN_TYPES_ENV}). Nothing was written.`);
  }

  // The token is verified (signature, expiry, skew) before any network call.
  const key = tokenKey(tokenSecretEnv);
  const nowSeconds = Math.floor(now() / 1000);
  if (confirm) {
    const refusal = checkToken(key, suppliedToken, nowSeconds, orgStr, typeStr, requested, allowDuplicate, links, domains);
    if (refusal) return fail(refusal);
  }
  const token = signToken(key, orgStr, typeStr, requested, allowDuplicate, links, domains, nowSeconds);

  // The organisation is always read, so the caller sees where the record will go.
  let orgName: string | null = null;
  try {
    const doc = await client.getRaw(`/organizations/${orgStr}`);
    const name = (Array.isArray(doc.data) ? doc.data[0] : doc.data)?.attributes?.["name"];
    if (!rawDocIsRestricted(doc) && typeof name === "string" && name !== "") orgName = name;
  } catch { /* refused below */ }
  if (orgName === null) return fail(`organisation ${orgStr} could not be read, so nothing can be created in it. Nothing was written.`);

  // 2. Field definitions and validation.
  const fields = await readFields(client, typeStr);
  const byKey = new Map(fields.map((f) => [f.nameKey, f]));

  const unvalidated: string[] = [];
  for (const [key, value] of Object.entries(requested)) {
    const f = byKey.get(key);
    if (!f) return fail(`"${key}" is not a field of this asset type. Use the kebab-case name-key. Nothing was written.`);
    if (f.kind === "Tag") {
      return fail(`field "${key}" is a Tag field; it cannot be set in traits. Supply record ids in \`links\` instead. Nothing was written.`);
    }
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

  const planned: (Extract<LinkDecision, { ok: true }> & { ids: string[] })[] = [];
  for (const [name, ids] of links) {
    const decision = linkDecision(linkSettings, typeStr, fields, name);
    if (!decision.ok) return fail(`${decision.reason}. Nothing was written.`);
    planned.push({ ...decision, ids });
  }

  // The type's one Domains field, found the same way as update_asset_domains finds it.
  const domainsField = isDomainType(domainTypesEnv, typeStr) ? domainField(fields, {}) : null;
  if (domains.length > 0 && typeof domainsField === "string") return fail(`${domainsField}. Nothing was written.`);
  const domainsKey = domainsField !== null && typeof domainsField !== "string" ? domainsField.nameKey : null;

  for (const f of fields) {
    if (!f.required) continue;
    if (f.kind === "Tag") {
      if (links.has(f.nameKey)) continue;
      if (f.nameKey === domainsKey) {
        if (domains.length > 0) continue;
        return fail(`required field "${f.nameKey}" links to domains and was not supplied; give the domain names in \`domains\` (see list_domains). Nothing was written.`);
      }
      const decision = linkDecision(linkSettings, typeStr, fields, f.nameKey);
      return fail(
        decision.ok
          ? `required field "${f.nameKey}" is a Tag field and was not supplied; supply it in \`links\`. Nothing was written.`
          : `required field "${f.nameKey}" is a Tag field this tool may not set links on, so this asset type cannot be created with it: ${decision.reason}. Nothing was written.`
      );
    }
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

  // 2b. Link targets: the same checks as update_asset_links, on preview and again on confirm.
  const linkIds: Record<string, number[]> = {};
  const linkLabels: Record<string, string[]> = {};
  const linkInfo: Record<string, { label: string; links_to: string }> = {};
  const linkWarnings: string[] = [];
  for (const p of planned) {
    const checked = await checkLinkTargets(client, p.kind, p.ids, orgStr);
    if ("content" in checked) return checked;
    linkIds[p.field.nameKey] = checked.records.map((r) => r.id);
    linkLabels[p.field.nameKey] = checked.records.map((r) => r.label);
    linkInfo[p.field.nameKey] = { label: p.field.label || p.field.nameKey, links_to: p.kind.plural };
    linkWarnings.push(...checked.warnings);
  }
  if (domains.length > 0 && domainsField !== null && typeof domainsField !== "string") {
    const resolved = await resolveDomains(client, orgStr, domains);
    if (typeof resolved === "string") return fail(`${resolved}. Nothing was written.`);
    linkIds[domainsField.nameKey] = resolved.map((d) => d.id);
    linkLabels[domainsField.nameKey] = resolved.map((d) => d.name);
    linkInfo[domainsField.nameKey] = { label: domainsField.label || domainsField.nameKey, links_to: "Domains" };
  }
  const linkOutput = Object.keys(linkIds).length > 0 ? { links: linkLabels, link_fields: linkInfo } : {};
  const passwordWarnings = (verb: "will be" | "was") =>
    fields.filter((f) => f.kind === "Password").map((f) =>
      `Password field "${f.nameKey}"${f.label ? ` (${f.label})` : ""} ${verb} left empty: passwords are never accepted by this tool, so fill it in by hand in IT Glue. Never put a password or key in any other field, such as notes.`);

  // 3. Body: supplied traits, plus unsupplied checkboxes as explicit false.
  const sent: Record<string, unknown> = { ...requested, ...linkIds };
  for (const f of fields) {
    if (f.kind === "Checkbox" && !(f.nameKey in sent)) sent[f.nameKey] = false;
  }

  // 4. Duplicate guard. A title can be made of several fields; only supplied text can be compared.
  const titleFields = fields.filter((f) => f.useForTitle);
  const compared = titleFields.flatMap((f): [string, string][] => {
    const v = sent[f.nameKey];
    return typeof v === "string" && v.trim() !== "" ? [[f.nameKey, titleKey(v)]] : [];
  });
  const names = (keys: string[]) => keys.map((k) => `"${k}"`).join(", ");
  const skipped = titleFields.map((f) => f.nameKey).filter((k) => !compared.some(([key]) => key === k));
  let duplicate: { checked: boolean; note?: string; matchingIds?: string[]; possibleIds?: string[] };
  let nearWarning: string | null = null;
  let titleWarning: string | null = null;
  if (titleFields.length === 0) {
    duplicate = { checked: false, note: "This asset type has no use-for-title field, so no duplicate check was possible." };
  } else if (compared.length === 0) {
    titleWarning = `The title field(s) ${names(skipped)} had no text value supplied, so no duplicate check was possible.`;
    duplicate = { checked: false, note: titleWarning };
  } else {
    let found: { matches: string[]; near: string[] };
    try {
      found = await findDuplicates(client, orgStr, typeStr, compared);
    } catch (e) {
      return fail(`could not run the duplicate check: ${e instanceof Error ? e.message : String(e)}. Nothing was written.`);
    }
    if (skipped.length > 0) {
      titleWarning = `Only part of the title was compared for duplicates (${names(compared.map(([k]) => k))}); ${names(skipped)} was not compared. Search for the record in IT Glue if unsure.`;
    }
    if (found.near.length > 0) {
      nearWarning = `${found.near.length} existing record(s) may be the same record (ids ${found.near.join(", ")}): the title fields filled in there match, but another title field is blank. Compare them in IT Glue.`;
    }
    duplicate = {
      checked: true,
      matchingIds: found.matches,
      ...(found.near.length > 0 ? { possibleIds: found.near } : {}),
      ...(titleWarning ? { note: titleWarning } : {}),
    };
  }
  const dupIds = duplicate.matchingIds ?? [];
  const isDuplicate = dupIds.length > 0;

  const warningsFor = (verb: "will be" | "was") => [...linkWarnings, ...(fields.some((f) => f.kind === "Password") ? passwordWarnings(verb) : freeTextWarnings(fields, requested)), ...(titleWarning ? [titleWarning] : []), ...(nearWarning ? [nearWarning] : [])];
  const warningOutput = (verb: "will be" | "was") => {
    const list = warningsFor(verb);
    return list.length > 0 ? { warnings: list } : {};
  };
  const cardChanges = [
    cardChange("organization", null, `${orgName} (id ${orgStr})`, "Organisation"),
    ...Object.entries(sent).map(([k, v]) => cardChange(k, null, linkLabels[k]?.join("; ") ?? v, linkInfo[k] ? `${linkInfo[k].label} (${linkInfo[k].links_to})` : byKey.get(k)?.label || undefined)),
  ];
  const cardWarnings: string[] = [];
  if (isDuplicate) cardWarnings.push(`${dupIds.length} existing record(s) in this organisation already have this title (ids ${dupIds.join(", ")}).`);
  const unv = unvalidatedSelectOutput(unvalidated).warning;
  if (unv) cardWarnings.push(unv);
  const titleVal = compared.length > 0 ? (sent[compared[0][0]] as string) : null;
  const makeCard = (args2: Record<string, unknown> | null, url: string | null, verb: "will be" | "was" = "will be") =>
    cardFor("create", "flexible asset", titleVal, url, cardChanges, [...cardWarnings, ...warningsFor(verb)], args2);

  // 5. Preview.
  if (!confirm) {
    return ok({
      preview: true,
      written: false,
      organization_id: orgStr,
      organization_name: orgName,
      flexible_asset_type_id: typeStr,
      traits: sent,
      ...linkOutput,
      ...warningOutput("will be"),
      duplicateCheck: duplicate,
      duplicateWarning: isDuplicate
        ? `${dupIds.length} existing record(s) in this organisation already have this title (ids ${dupIds.join(", ")}). Confirm will be refused unless allow_duplicate=true (a different allow_duplicate gives a different preview_token).`
        : null,
      preview_token: token,
      ...unvalidatedSelectOutput(unvalidated),
      note: "Nothing was written. Call again with the same arguments plus confirm=true and preview_token to create.",
      _card: makeCard(
        { organization_id: args?.["organization_id"], flexible_asset_type_id: args?.["flexible_asset_type_id"], traits: requested, ...(links.size > 0 ? { links: args?.["links"] } : {}), ...(domains.length > 0 ? { domains: args?.["domains"] } : {}), ...(allowDuplicate ? { allow_duplicate: true } : {}), confirm: true, preview_token: token },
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
    if (id === null) return fail("IT Glue accepted the create but returned no usable id; search IT Glue for the new record before retrying.");
    createdId = String(id);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const rejected = /\(4\d\d\)/.test(msg);
    return fail(
      `${rejected ? "IT Glue rejected the create" : "The create call failed"}: ${msg}. ${rejected ? REFUSED_CREATE_NOTE : "The outcome is unknown; search for the record before retrying."}`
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
      let got = after.traits[k];
      // A Tag field reads back as { type, values }. A value that is not ids is never printed.
      if (f.kind === "Tag" && got !== undefined && got !== null) {
        got = tagReadToWrite(got);
        if (got === null) {
          diffs.push(`${k}: tag value after create cannot be read back as ids`);
          continue;
        }
      }
      if (JSON.stringify(norm(f.kind, got)) !== JSON.stringify(norm(f.kind, want))) {
        diffs.push(`${k}: expected ${JSON.stringify(want)} but found ${JSON.stringify(got ?? null)}`);
      }
    }
  } catch (e) {
    diffs = [`could not re-read the new record: ${e instanceof Error ? e.message : String(e)}`];
  }
  const verification = { verified: diffs.length === 0, differences: diffs };
  const doneC = doneCard(makeCard(null, url, "was"), { written: true, verified: diffs.length === 0, differences: diffs, id: createdId });
  if (diffs.length > 0) {
    return {
      content: [
        {
          type: "text",
          text: `CREATED BUT VERIFICATION FAILED (new asset id ${createdId}): ${diffs.join("; ")}\n${JSON.stringify({ id: createdId, url, verification, ...warningOutput("was"), ...unvalidatedSelectOutput(unvalidated), _card: doneC }, null, 2)}`,
        },
      ],
      isError: true,
    };
  }
  return ok({ written: true, id: createdId, url, organization_id: orgStr, organization_name: orgName, flexible_asset_type_id: typeStr, traits: sent, ...linkOutput, ...warningOutput("was"), verification, ...unvalidatedSelectOutput(unvalidated), _card: doneC });
}
