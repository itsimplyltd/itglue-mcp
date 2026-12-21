/**
 * update_configuration: preview-first edit of an IT Glue configuration.
 *
 * Off by default (ITGLUE_CONFIG_WRITE_ENABLED). On a configuration that is synced
 * (or whose sync status is unknown) only `notes` may be changed, because the next
 * Datto RMM / Autotask PSA sync would overwrite anything else. The exception is a
 * record synced ONLY from Autotask PSA: IT Glue leaves a small set of fields
 * editable there (AUTOTASK_SYNC_EDITABLE_FIELDS) and locks everything else,
 * notes included. See configuration-sync.ts for the signals used.
 */
import { fail, type ToolResult } from "./flexible-asset-update.js";
import { rawDocIsRestricted, RESTRICTED_MESSAGE } from "./restricted.js";
import { detectConfigSync, isAutotaskOnlySync, readConfigurationRaw, type SyncBlock } from "./configuration-sync.js";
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

/** The only field allowed on a synced or unknown-sync configuration. */
export const SYNCED_ALLOWED_FIELDS = ["notes"];

/**
 * Fields IT Glue leaves editable on a configuration synced only from Autotask PSA
 * (taken from IT Glue's own Edit Configuration form). Every other field, including
 * notes, is owned by the Autotask sync there.
 */
export const AUTOTASK_SYNC_EDITABLE_FIELDS: readonly string[] = [
  "hostname",
  "primary_ip",
  "mac_address",
  "default_gateway",
  "operating_system_id",
  "operating_system_notes",
  "warranty_expires_at",
  "purchased_at",
];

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

  const autotaskOnly = isAutotaskOnlySync(sync);
  if (autotaskOnly) {
    const blocked = Object.keys(attributes).filter((k) => !AUTOTASK_SYNC_EDITABLE_FIELDS.includes(k));
    if (blocked.length > 0) {
      return fail(
        `cannot change ${blocked.join(", ")}: owned by the Autotask sync on this configuration (synced from Autotask PSA), so the change would be overwritten. Edit ${blocked.length === 1 ? "it" : "them"} in Autotask instead. Editable here: ${AUTOTASK_SYNC_EDITABLE_FIELDS.join(", ")}. Nothing was written. sync=${JSON.stringify(sync)}`
      );
    }
  } else if (sync.synced !== false) {
    const blocked = Object.keys(attributes).filter((k) => !SYNCED_ALLOWED_FIELDS.includes(k));
    if (blocked.length > 0) {
      const why =
        sync.synced === true
          ? `this configuration is synced from ${sync.sources.join(", ") || "an integration"}`
          : "this configuration's sync status could not be determined (treated as synced)";
      return fail(
        `cannot change ${blocked.join(", ")}: ${why}, and the change would be overwritten by the next sync. Edit it in the source system (Datto RMM / Autotask) instead. Only notes can be changed here. Nothing was written. sync=${JSON.stringify(sync)}`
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
      if (autotaskOnly) warnings.push(`Synced only from Autotask PSA; only ${AUTOTASK_SYNC_EDITABLE_FIELDS.join(", ")} may be changed here (everything else, including notes, is owned by the Autotask sync).`);
      else if (sync.synced === true) warnings.push(`Synced from ${sync.sources.join(", ") || "an integration"}; only notes may be changed here.`);
      else if (sync.synced === "unknown") warnings.push("Sync status unknown; only notes may be changed here.");
      const changes = Object.keys(attributes)
        .map((k) => change(k, before.attrs[kebab(k)], attributes[k]))
        .filter((c) => !same(c.before, c.after));
      return { changes, noop: changes.length === 0 };
    },
    write: () => client.patch(`/configurations/${id}`, { data: { type: "configurations", attributes } }),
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

