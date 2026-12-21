/**
 * Sync rule for editing or deleting configuration interfaces (update_configuration_interface,
 * delete_configuration_interface).
 *
 * Datto RMM owns and repopulates the interfaces of an RMM-synced configuration, so an edit or
 * delete there would be undone (or is simply wrong). A PSA-only (Autotask) sync does not own
 * interfaces, so those configurations are allowed. Fails closed:
 *
 *  - synced === false      -> allowed
 *  - synced === "unknown"  -> refused (sync state could not be determined)
 *  - synced === true       -> refused when ANY RMM signal is present, otherwise allowed
 *
 * RMM signals: rmm-records or rmm-adapters-resources relationship count > 0, an included
 * resource of an rmm-records / rmm-adapters-resources type, a truthy rmm-integration style
 * attribute, or a named sync source that looks like an RMM (rmm / datto).
 */
import type { SyncBlock } from "./configuration-sync.js";

const RMM_REL = /^rmm[-_](records?|adapters[-_]resources?)$/i;
const RMM_TYPE = /rmm[-_]?(records?|adapters?[-_]?resources?)/i;
const RMM_SOURCE = /rmm|datto/i;

function truthyFlag(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === "") return false;
  if (typeof v === "string") return !/^(false|disabled|none|off|inactive|manual)$/i.test(v.trim());
  return true;
}

/** True when the sync block carries any RMM signal. */
export function hasRmmSignal(sync: SyncBlock): boolean {
  const counts = sync.signals["relationshipCounts"];
  if (counts && typeof counts === "object") {
    for (const [k, n] of Object.entries(counts as Record<string, unknown>)) {
      if (RMM_REL.test(k) && typeof n === "number" && n > 0) return true;
    }
  }
  const included = sync.signals["includedAdapterResources"];
  if (Array.isArray(included) && included.some((t) => typeof t === "string" && RMM_TYPE.test(t))) return true;
  const attrs = sync.signals["attributes"];
  if (attrs && typeof attrs === "object") {
    for (const [k, v] of Object.entries(attrs as Record<string, unknown>)) {
      if (/rmm/i.test(k) && truthyFlag(v)) return true;
    }
  }
  return sync.sources.some((s) => RMM_SOURCE.test(s));
}

/** True only when the full RMM include was used and both RMM relationship counts came back as exactly 0. */
function rmmAbsenceConfirmed(sync: SyncBlock): boolean {
  const inc = sync.signals["includeUsed"];
  if (typeof inc !== "string" || !/rmm_records/.test(inc) || !/rmm_adapters_resources/.test(inc)) return false;
  const counts = sync.signals["relationshipCounts"];
  if (!counts || typeof counts !== "object") return false;
  const c = counts as Record<string, unknown>;
  const pick = (a: string, b: string) => (c[a] !== undefined ? c[a] : c[b]);
  return pick("rmm-records", "rmm_records") === 0 && pick("rmm-adapters-resources", "rmm_adapters_resources") === 0;
}

/** Refusal message for the sync state, or null when interface edits are allowed. */
export function interfaceSyncRefusal(sync: SyncBlock, what: string): string | null {
  if (sync.synced === "unknown") {
    return `this tool could not determine whether the configuration is synced, so it ${what} nothing. Nothing was written.`;
  }
  if (sync.synced === true && hasRmmSignal(sync)) {
    return `interfaces on RMM-synced configurations are managed by the RMM (${sync.sources.join(", ") || "RMM source"}); change them in the RMM, not here. Nothing was written.`;
  }
  if (sync.synced === true && !rmmAbsenceConfirmed(sync)) {
    return `this tool could not confirm the configuration is not RMM-synced (the RMM relationships were missing or non-zero), so it ${what} nothing. Nothing was written.`;
  }
  return null;
}
