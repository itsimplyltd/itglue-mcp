/**
 * update_configuration_interface and delete_configuration_interface: preview-first edit and
 * removal of a network interface on an existing configuration.
 *
 * IT Glue API (https://api.itglue.com/developer/, "Configuration Interfaces"):
 *   PATCH  /configurations/{configuration_id}/relationships/configuration_interfaces/{id}
 *   DELETE /configurations/{configuration_id}/relationships/configuration_interfaces/{id}
 * (the docs list no top-level DELETE and no bulk delete).
 *
 * Both tools sit behind ITGLUE_CONFIG_WRITE_ENABLED and fail closed before any write:
 *  - the configuration must be readable, not restricted and not archived;
 *  - the interface must belong to that configuration (never acted on by id alone);
 *  - the configuration must not be RMM-synced and its sync state must be determinable
 *    (see interface-rmm-guard.ts). PSA-only (Autotask) and unsynced records are allowed.
 *
 * update: expected_updated_at guard, re-read verify (MACs compared normalised).
 * delete: HMAC preview_token bound to configuration_id + interface_id + the interface's
 * updated_at (600 s, single use), re-list to verify the interface is gone. IT Glue has no undo.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { fail, type RawResource, type ToolResult } from "./flexible-asset-update.js";
import { CONFIG_WRITE_ENV, configWriteEnabled } from "./configuration-update.js";
import { detectConfigSync, readConfigurationRaw } from "./configuration-sync.js";
import { interfaceSyncRefusal } from "./interface-rmm-guard.js";
import { finish, posInt, res, runExisting, snapOf, type WriteClient } from "./guarded-writes.js";
import { PREVIEW_TOKEN_TTL_SECONDS, tokenKey } from "./flexible-asset-create.js";
import { consumePreviewToken } from "./token-replay.js";
import { readConfirm } from "./confirm-flag.js";
import { rawDocIsRestricted, RESTRICTED_MESSAGE } from "./restricted.js";
import { cardFor, change, previewBody } from "./write-card.js";
import { ok } from "./flexible-asset-update.js";
import { describeReadFailure } from "./http-error.js";
import { isTrue, normaliseMac, normIp, normMacLoose } from "./configuration-interfaces.js";

type Args = Record<string, unknown>;

const ATTRIBUTE_KEYS = ["name", "ip_address", "mac_address", "primary", "notes"];
const UPDATE_CONTROL = ["configuration_id", "interface_id", "confirm", "expected_updated_at"];
const TOKEN_SKEW_SECONDS = 30;

const kebab = (f: string) => f.replace(/_/g, "-");
const blank = (v: unknown) => (v === null || v === undefined || v === "" ? "" : String(v));

/** Safe, bounded summary of a 4xx from a write: at most 3 title/detail strings of 200 characters. */
export function describeClientRejection(e: unknown, what: string): string | null {
  const msg = e instanceof Error ? e.message : String(e);
  const m = /\((4\d\d)\)/.exec(msg);
  if (!m) return null;
  let parts: string[] = [];
  try {
    const doc = JSON.parse(msg.slice(msg.indexOf(":") + 1).trim()) as { errors?: Array<{ title?: unknown; detail?: unknown }> };
    parts = (doc.errors ?? [])
      .flatMap((x) => [x?.title, x?.detail])
      .filter((t): t is string => typeof t === "string" && t !== "")
      .slice(0, 3)
      .map((t) => (t.length > 200 ? `${t.slice(0, 200)}...` : t));
  } catch { /* no usable detail */ }
  return `IT Glue rejected the ${what} (HTTP ${m[1]}${parts.length ? `: ${parts.join("; ")}` : ""}).`;
}

interface Context {
  cfgName: string | null;
  orgLabel: string | null;
  others: RawResource[];
  all: RawResource[];
  listPath: string;
  itemPath: string;
}

/** Shared fail-closed gate. Returns a refusal or the context. */
async function gate(client: WriteClient, cid: string, iid: string, tool: string): Promise<ToolResult | Context> {
  let first;
  try {
    first = await readConfigurationRaw(client, cid);
  } catch (e) {
    return fail(`Configuration ${cid} could not be read (${describeReadFailure(e)}), so it cannot be checked. Nothing was written.`);
  }
  if (rawDocIsRestricted(first.doc)) return fail(RESTRICTED_MESSAGE + " Nothing was written.");
  const cfg = res(first.doc);
  if (!cfg) return fail(`Configuration ${cid} could not be read. Nothing was written.`);
  if (cfg.attributes?.["archived"] === true) return fail(`Configuration ${cid} is archived; unarchive it before changing its interfaces. Nothing was written.`);
  const sync = detectConfigSync(first.doc, first.includeUsed);
  const refusal = interfaceSyncRefusal(sync, tool === "update_configuration_interface" ? "will not edit" : "will not delete");
  if (refusal) return fail(`cannot use ${tool} on configuration ${cid}: ${refusal} sync=${JSON.stringify(sync)}`);

  const listPath = `/configurations/${cid}/relationships/configuration_interfaces`;
  let all: RawResource[];
  try {
    const doc = await client.getRaw(listPath, { "page[size]": 1000 });
    all = (Array.isArray(doc.data) ? doc.data : doc.data ? [doc.data] : []) as RawResource[];
  } catch (e) {
    return fail(`The interfaces of configuration ${cid} could not be read (${describeReadFailure(e)}), so ownership of interface ${iid} cannot be checked. Nothing was written.`);
  }
  if (!all.some((r) => String(r.id) === iid)) {
    return fail(`Interface ${iid} does not belong to configuration ${cid}. Nothing was written.`);
  }
  const org = cfg.attributes?.["organization-name"];
  return {
    cfgName: typeof cfg.attributes?.["name"] === "string" ? (cfg.attributes["name"] as string) : null,
    orgLabel: org !== undefined && org !== null && String(org) !== "" ? String(org) : null,
    others: all.filter((r) => String(r.id) !== iid),
    all,
    listPath,
    itemPath: `${listPath}/${iid}`,
  };
}

const isFail = (x: ToolResult | Context): x is ToolResult => "content" in x;

function sameValue(k: string, a: unknown, b: unknown): boolean {
  if (k === "mac_address") return normMacLoose(a) === normMacLoose(b);
  if (k === "ip_address") return normIp(a) === normIp(b);
  if (k === "primary") return isTrue(a) === isTrue(b);
  return blank(a) === blank(b);
}

// ------------------------------------------------------------------ update ---

export async function updateConfigurationInterface(client: WriteClient, args: Args | undefined, enabledEnv: string | undefined): Promise<ToolResult> {
  if (!configWriteEnabled(enabledEnv)) {
    return fail(`update_configuration_interface is disabled on this server (${CONFIG_WRITE_ENV} is not set to true). Nothing was written.`);
  }
  const a = args ?? {};
  const cid = posInt(a["configuration_id"]);
  if (!cid) return fail("configuration_id must be a positive integer");
  const iid = posInt(a["interface_id"]);
  if (!iid) return fail("interface_id must be a positive integer");

  const attributes: Args = {};
  for (const [k, v] of Object.entries(a)) {
    if (UPDATE_CONTROL.includes(k)) continue;
    if (!ATTRIBUTE_KEYS.includes(k)) {
      return fail(`"${k}" is not a field this tool can set. Settable: ${ATTRIBUTE_KEYS.join(", ")}. Nothing was written.`);
    }
    if (v === undefined || v === null) continue;
    if (k === "primary") {
      if (typeof v !== "boolean") return fail('"primary" must be true or false. Nothing was written.');
      attributes[k] = v;
    } else if (k === "ip_address") {
      if (typeof v !== "string" || isIP(v.trim()) === 0) return fail('"ip_address" must be a valid IPv4 or IPv6 address. Nothing was written.');
      attributes[k] = v.trim();
    } else if (k === "mac_address") {
      const m = normaliseMac(v);
      if (!m) return fail('"mac_address" must be a valid MAC address (for example 00:11:22:AA:BB:CC). Nothing was written.');
      attributes[k] = m;
    } else {
      if (typeof v !== "string") return fail(`"${k}" must be a string. Nothing was written.`);
      if (k === "name" && v.trim() === "") return fail('"name" must be a non-empty string. Nothing was written.');
      attributes[k] = v;
    }
  }
  if (Object.keys(attributes).length === 0) return fail("provide at least one field to change (name, ip_address, mac_address, primary or notes)");

  const ctx = await gate(client, cid, iid, "update_configuration_interface");
  if (isFail(ctx)) return ctx;

  return runExisting({
    tool: "update_configuration_interface", args: a, action: "update", entityType: "configuration interface", id: iid,
    read: async () => snapOf(await client.getRaw(ctx.itemPath)),
    plan: (before, warnings) => {
      const changes = Object.keys(attributes)
        .filter((k) => !sameValue(k, before.attrs[kebab(k)], attributes[k]))
        .map((k) => change(k, before.attrs[kebab(k)], attributes[k]));
      const changed = new Set(changes.map((c) => c.field));
      if (changed.has("ip_address")) {
        const dup = ctx.others.filter((r) => normIp(r.attributes?.["ip-address"]) === normIp(attributes["ip_address"]));
        if (dup.length) warnings.push(`Another interface already has ip_address ${String(attributes["ip_address"])} on this configuration (id ${dup.map((r) => String(r.id)).join(", ")}).`);
      }
      if (changed.has("mac_address")) {
        const dup = ctx.others.filter((r) => normMacLoose(r.attributes?.["mac-address"]) === normMacLoose(attributes["mac_address"]));
        if (dup.length) warnings.push(`Another interface already has mac_address ${String(attributes["mac_address"])} on this configuration (id ${dup.map((r) => String(r.id)).join(", ")}).`);
      }
      if (changed.has("primary") && attributes["primary"] === true) {
        const prim = ctx.others.filter((r) => isTrue(r.attributes?.["primary"]));
        if (prim.length) warnings.push(`Another interface is already primary on this configuration (id ${prim.map((r) => String(r.id)).join(", ")}).`);
      }
      return { changes, noop: changes.length === 0 };
    },
    write: async () => {
      try {
        return await client.patch(ctx.itemPath, { data: { type: "configuration_interfaces", attributes } });
      } catch (e) {
        const safe = describeClientRejection(e, "change");
        if (safe) throw new Error(`${safe} (${/\((4\d\d)\)/.exec(e instanceof Error ? e.message : "")?.[1] ?? "4xx"})`, { cause: e });
        throw e;
      }
    },
    verify: (_b, after) =>
      after === null ? null : Object.keys(attributes)
        .filter((k) => !sameValue(k, after.attrs[kebab(k)], attributes[k]))
        .map((k) => `${k}: expected ${JSON.stringify(attributes[k])} but found ${JSON.stringify(after.attrs[kebab(k)] ?? null)}`),
    fields: { configuration_id: cid, configuration: ctx.cfgName },
  });
}

// ------------------------------------------------------------------ delete ---

function signDeleteToken(key: Buffer, cid: string, iid: string, stamp: string, issuedAt: number): string {
  const body = JSON.stringify({ tool: "delete_configuration_interface", configuration_id: cid, interface_id: iid, updated_at: stamp, issued_at: issuedAt });
  return `${issuedAt}.${createHmac("sha256", key).update(body).digest("hex")}`;
}

function checkDeleteToken(key: Buffer, cid: string, iid: string, stamp: string, supplied: unknown, now: number): string | null {
  const s = typeof supplied === "string" ? supplied : undefined;
  const m = s ? /^(\d{1,12})\.([0-9a-f]{64})$/.exec(s) : null;
  if (!m) return "confirm=true requires the preview_token of a preview of this interface: run the preview first and pass its preview_token; nothing was written";
  const issuedAt = Number(m[1]);
  if (issuedAt > now + TOKEN_SKEW_SECONDS) return "the preview_token is dated in the future and is refused; run the preview again; nothing was written";
  if (now - issuedAt > PREVIEW_TOKEN_TTL_SECONDS) {
    return `the preview_token has expired (valid for ${PREVIEW_TOKEN_TTL_SECONDS} seconds): run the preview again; nothing was written`;
  }
  const expected = Buffer.from(signDeleteToken(key, cid, iid, stamp, issuedAt));
  const got = Buffer.from(s as string);
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) {
    return "the preview_token does not match this configuration and interface as they are now (different ids, or the interface changed since the preview): run the preview again; nothing was written";
  }
  return null;
}

export async function deleteConfigurationInterface(
  client: WriteClient,
  args: Args | undefined,
  enabledEnv: string | undefined,
  tokenSecret?: string,
  now: () => number = Date.now
): Promise<ToolResult> {
  if (!configWriteEnabled(enabledEnv)) {
    return fail(`delete_configuration_interface is disabled on this server (${CONFIG_WRITE_ENV} is not set to true). Nothing was written.`);
  }
  const a = args ?? {};
  const cid = posInt(a["configuration_id"]);
  if (!cid) return fail("configuration_id must be a positive integer");
  const iid = posInt(a["interface_id"]);
  if (!iid) return fail("interface_id must be a positive integer");
  for (const k of Object.keys(a)) {
    if (!["configuration_id", "interface_id", "confirm", "preview_token"].includes(k)) {
      return fail(`"${k}" is not an argument of this tool. Nothing was written.`);
    }
  }
  const flag = readConfirm(a);
  if (flag.error) return fail(flag.error);

  const ctx = await gate(client, cid, iid, "delete_configuration_interface");
  if (isFail(ctx)) return ctx;

  let snap;
  try {
    snap = snapOf(await client.getRaw(ctx.itemPath));
  } catch (e) {
    return fail(`Interface ${iid} could not be read (${describeReadFailure(e)}). Nothing was written.`);
  }
  if (snap.stamp === null) return fail("the interface reports no updated-at, so a guarded delete cannot be offered for it. Nothing was written.");

  const key = tokenKey(tokenSecret);
  const nowSeconds = Math.floor(now() / 1000);
  const label = snap.name ?? `interface ${iid}`;
  const lost = ["name", "ip-address", "mac-address", "primary", "notes"].map((k) => change(k.replace(/-/g, "_"), snap.attrs[k] ?? null, null));
  const warnings = [
    "IRREVERSIBLE: IT Glue has no undo. The interface and every value shown below are lost.",
    ...(isTrue(snap.attrs["primary"]) && ctx.others.length > 0
      ? [`This is the primary interface and ${ctx.others.length} other interface(s) remain (id ${ctx.others.map((r) => String(r.id)).join(", ")}); none will be primary afterwards.`]
      : []),
  ];
  const fields = { configuration_id: cid, interface_id: iid, configuration: ctx.cfgName, record: snap.name, updated_at: snap.stamp };
  const summary = `Delete interface ${label} (${iid}) from ${ctx.cfgName ?? "configuration"} (${cid})`;

  if (!flag.confirm) {
    const token = signDeleteToken(key, cid, iid, snap.stamp, nowSeconds);
    const confirmArgs = { configuration_id: cid, interface_id: iid, confirm: true, preview_token: token };
    const card = cardFor("delete", "configuration interface", label, null, lost, warnings, confirmArgs, summary);
    return ok(previewBody(card, { ...fields, will_be_lost: lost, warnings, preview_token: token },
      "Nothing was deleted. Call again with the same configuration_id and interface_id plus confirm=true and preview_token to delete. IT Glue has no undo."));
  }

  const refusal = checkDeleteToken(key, cid, iid, snap.stamp, a["preview_token"], nowSeconds);
  if (refusal) return fail(refusal);
  const replay = consumePreviewToken(String(a["preview_token"]), nowSeconds, PREVIEW_TOKEN_TTL_SECONDS, "delete an interface");
  if (replay) return fail(replay);

  try {
    await client.delete(ctx.itemPath);
  } catch (e) {
    const safe = describeClientRejection(e, "delete");
    if (safe) {
      let state = "The interfaces could not be re-listed, so the outcome is unknown; check them before retrying.";
      try {
        const doc = await client.getRaw(ctx.listPath, { "page[size]": 1000 });
        const now = (Array.isArray(doc.data) ? doc.data : doc.data ? [doc.data] : []) as RawResource[];
        state = now.some((r) => String(r.id) === iid)
          ? "The interfaces were re-listed and this one is still there, so nothing was deleted."
          : "The interfaces were re-listed and this one is GONE even though IT Glue refused the delete.";
      } catch { /* unknown outcome */ }
      return fail(`${safe} ${state}`);
    }
    return fail(`The delete outcome is unknown (${describeReadFailure(e)}); re-list the configuration's interfaces before retrying.`);
  }

  let diffs: string[] | null;
  try {
    const doc = await client.getRaw(ctx.listPath, { "page[size]": 1000 });
    const left = (Array.isArray(doc.data) ? doc.data : doc.data ? [doc.data] : []) as RawResource[];
    diffs = left.some((r) => String(r.id) === iid) ? [`interface ${iid} still exists after the delete`] : [];
  } catch {
    diffs = null;
  }
  const card = cardFor("delete", "configuration interface", label, null, lost, warnings, null, summary);
  return finish(card, { ...fields, changes: lost, deleted: diffs !== null && diffs.length === 0 }, diffs, iid, "DELETE SENT BUT VERIFICATION FAILED");
}
