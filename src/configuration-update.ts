/**
 * update_configuration: preview-first edit of an IT Glue configuration.
 *
 * Off by default (ITGLUE_CONFIG_WRITE_ENABLED). On a configuration positively detected as
 * synced (Datto RMM and/or Autotask PSA) the only field IT Glue's API accepts is
 * `purchased_at` (SYNCED_EDITABLE_FIELDS). If the sync state cannot be determined the tool
 * fails closed and refuses every field. See configuration-sync.ts for the signals used.
 */
import { fail, type ToolResult } from "./flexible-asset-update.js";
import { rawDocIsRestricted, RESTRICTED_MESSAGE } from "./restricted.js";
import { detectConfigSync, readConfigurationRaw, type SyncBlock } from "./configuration-sync.js";
import { runExisting, snapOf, type Snap, type WriteClient } from "./guarded-writes.js";
import { change } from "./write-card.js";

export const CONFIG_WRITE_ENV = "ITGLUE_CONFIG_WRITE_ENABLED";

export function configWriteEnabled(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((value ?? "").trim());
}

export type Kind = "string" | "date" | "id";

/** Settable fields (v1) and their value kind. Passwords, attachments, interfaces and `restricted` are deliberately absent. */
export const CONFIG_FIELDS: Record<string, Kind> = {
  name: "string",
  hostname: "string",
  primary_ip: "string",
  mac_address: "string",
  default_gateway: "string",
  serial_number: "string",
  asset_tag: "string",
  position: "string",
  installed_by: "string",
  purchased_by: "string",
  notes: "string",
  operating_system_notes: "string",
  warranty_expires_at: "date",
  installed_at: "date",
  purchased_at: "date",
  configuration_status_id: "id",
  contact_id: "id",
  location_id: "id",
  manufacturer_id: "id",
  model_id: "id",
  operating_system_id: "id",
  configuration_type_id: "id",
};

/**
 * The only field allowed on a record positively detected as synced.
 *
 * Observed 2026-12-22: IT Glue's API answers HTTP 422 to any other attribute on ANY synced
 * resource (Autotask or Datto RMM), unlike its web form: "Attributes other than archived,
 * purchased_at, restricted, mitp_device_expiration_date, mitp_end_of_life_date cannot be
 * updated for a synced resource". archived and restricted are not settable by this tool and the
 * MITP dates are not in CONFIG_FIELDS, so purchased_at is the only one that applies.
 */
export const SYNCED_EDITABLE_FIELDS: readonly string[] = ["purchased_at"];

/** Safe, bounded 422 summary: only errors[].title / detail (at most 3, 200 chars each) from a patch() error. */
function describeWriteRejection(e: unknown): string | null {
  const msg = e instanceof Error ? e.message : String(e);
  if (!/\(422\)/.test(msg)) return null;
  let parts: string[] = [];
  try {
    const doc = JSON.parse(msg.slice(msg.indexOf(":") + 1).trim()) as { errors?: Array<{ title?: unknown; detail?: unknown }> };
    parts = (doc.errors ?? [])
      .flatMap((x) => [x?.title, x?.detail])
      .filter((t): t is string => typeof t === "string" && t !== "")
      .slice(0, 3)
      .map((t) => (t.length > 200 ? `${t.slice(0, 200)}...` : t));
  } catch { /* no usable detail */ }
  return `IT Glue rejected the change (HTTP 422${parts.length ? `: ${parts.join("; ")}` : ""}). On a synced record IT Glue's API only accepts purchased_at; change other fields in the source system (Autotask / Datto RMM). Nothing was written.`;
}

const CONTROL_KEYS = ["id", "confirm", "expected_updated_at"];
export const kebab = (f: string) => f.replace(/_/g, "-");

export function validate(field: string, kind: Kind, v: unknown): string | null {
  if (kind === "string") return typeof v === "string" && (field !== "name" || v.trim() !== "") ? null : `"${field}" must be ${field === "name" ? "a non-empty " : "a "}string`;
  if (kind === "date") return typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? null : `"${field}" must be a date (YYYY-MM-DD)`;
  const s = String(v);
  return /^[1-9]\d*$/.test(s) && (typeof v === "number" || typeof v === "string") ? null : `"${field}" must be a positive integer id`;
}

export const same = (a: unknown, b: unknown) => (a === null || a === undefined || a === "" ? "" : String(a)) === (b === null || b === undefined || b === "" ? "" : String(b));

export async function updateConfiguration(
  client: WriteClient,
  args: Record<string, unknown> | undefined,
  enabledEnv: string | undefined
): Promise<ToolResult> {
  if (!configWriteEnabled(enabledEnv)) {
    return fail(`update_configuration is disabled on this server (${CONFIG_WRITE_ENV} is not set to true). Nothing was written.`);
  }
  const a = args ?? {};
  const id = String(a["id"] ?? "");
  if (!/^[1-9]\d*$/.test(id)) return fail("id must be a positive integer");

  const attributes: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a)) {
    if (CONTROL_KEYS.includes(k)) continue;
    const kind = CONFIG_FIELDS[k];
    if (!kind) return fail(`"${k}" is not a field this tool can set. Settable: ${Object.keys(CONFIG_FIELDS).join(", ")}. Passwords, attachments, interfaces and restricted are never changed. Nothing was written.`);
    const problem = validate(k, kind, v);
    if (problem) return fail(`${problem}. Nothing was written.`);
    attributes[k] = kind === "id" ? Number(v) : v;
  }
  if (Object.keys(attributes).length === 0) return fail("provide at least one field to change");

  // Raw read with the sync includes; detect before anything else.
  const first = await readConfigurationRaw(client, id);
  if (rawDocIsRestricted(first.doc)) return fail(RESTRICTED_MESSAGE + " Nothing was written.");
  const sync: SyncBlock = detectConfigSync(first.doc, first.includeUsed);

  if (sync.synced === "unknown") {
    return fail(
      `cannot change ${Object.keys(attributes).join(", ")}: this tool could not determine whether this configuration is synced, so it will not write any field (not even ${SYNCED_EDITABLE_FIELDS.join(", ")}). Synced records accept only ${SYNCED_EDITABLE_FIELDS.join(", ")}. Nothing was written. sync=${JSON.stringify(sync)}`
    );
  }
  if (sync.synced === true) {
    const blocked = Object.keys(attributes).filter((k) => !SYNCED_EDITABLE_FIELDS.includes(k));
    if (blocked.length > 0) {
      return fail(
        `cannot change ${blocked.join(", ")}: this configuration is synced from ${sync.sources.join(", ") || "an integration"} and synced records accept only ${SYNCED_EDITABLE_FIELDS.join(", ")} (IT Glue's API rejects every other field, notes included, on a synced record; archived/restricted/MITP dates are not set by this tool). Change ${blocked.length === 1 ? "it" : "them"} in the source system (Autotask / Datto RMM), or in the IT Glue web UI where it allows it. The request is refused whole. Nothing was written. sync=${JSON.stringify(sync)}`
      );
    }
  }

  const toSnap = (doc: typeof first.doc): Snap => snapOf(doc);
  let used = false;
  return runExisting({
    tool: "update_configuration", args: a, action: "update", entityType: "configuration", id,
    read: async () => {
      if (!used) {
        used = true;
        return toSnap(first.doc);
      }
      return toSnap((await readConfigurationRaw(client, id)).doc);
    },
    plan: (before, warnings) => {
      if (sync.synced === true) warnings.push(`Synced from ${sync.sources.join(", ") || "an integration"}; synced records accept only ${SYNCED_EDITABLE_FIELDS.join(", ")}.`);
      const changes = Object.keys(attributes)
        .map((k) => change(k, before.attrs[kebab(k)], attributes[k]))
        .filter((c) => !same(c.before, c.after));
      return { changes, noop: changes.length === 0 };
    },
    write: async () => {
      try {
        return await client.patch(`/configurations/${id}`, { data: { type: "configurations", attributes } });
      } catch (e) {
        const safe = describeWriteRejection(e);
        if (safe) throw new Error(`${safe} (422)`, { cause: e });
        throw e;
      }
    },
    verify: (_b, after) =>
      after === null ? null : Object.keys(attributes)
        .filter((k) => !same(after.attrs[kebab(k)], attributes[k]))
        .map((k) => `${k}: expected ${JSON.stringify(attributes[k])} but found ${JSON.stringify(after.attrs[kebab(k)] ?? null)}`),
    fields: { sync },
  });
}

/** get_configuration helper: adds the raw-derived sync block to the normalised record. */
export async function syncBlockFor(client: WriteClient, id: string): Promise<SyncBlock> {
  try {
    const { doc, includeUsed } = await readConfigurationRaw(client, id);
    return detectConfigSync(doc, includeUsed);
  } catch (e) {
    return { synced: "unknown", sources: [], signals: { error: e instanceof Error ? e.message : String(e) } };
  }
}

