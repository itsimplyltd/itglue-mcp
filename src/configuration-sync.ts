/**
 * Sync detection for IT Glue configurations.
 *
 * A configuration synced from Datto RMM / Autotask PSA (or any other IT Glue
 * integration) is overwritten by the next sync, so an edit made here would be
 * silently lost. The library-normalised `psaIntegration` / `syncActive` fields
 * are NOT reliable (they read null/false even for a known RMM-synced record),
 * so this module reads the RAW JSON:API document and combines every signal the
 * API offers:
 *
 *  1. relationships.adapters-resources / rmm-records / rmm-adapters-resources
 *     (requested with include=adapters_resources,rmm_records,rmm_adapters_resources)
 *     holding any linkage data.
 *  2. Included resources of an adapters-resources / rmm-records type, and any
 *     adapters-resources-errors (an error record still means an adapter is bound).
 *  3. Attributes psa-integration / rmm-integration / sync-active / integration-type
 *     style flags, when present and truthy (documented nowhere, seen in some tenants).
 *
 * Result is true (a positive signal), false (well-formed record whose
 * adapters-resources relationship was returned and is empty, with no other
 * signal) or "unknown" (anything else: include rejected, relationship absent,
 * malformed document). Callers must treat "unknown" like true.
 *
 * Docs: https://api.itglue.com/developer/ (Configurations: include options
 * adapters_resources, rmm_records, rmm_adapters_resources; PATCH note that an
 * externally synced record returns 422 for attributes other than archived,
 * asset_tag, notes, purchased_at, restricted, serial_number, warranty_expires_at, ...).
 * The docs do not describe the adapters-resources attributes, so source names
 * are read defensively. MUST be verified live before enabling writes.
 */
import type { RawClient, RawDoc, RawResource } from "./flexible-asset-update.js";
import { isPlainObject } from "./flexible-asset-update.js";

export interface SyncBlock {
  synced: true | false | "unknown";
  sources: string[];
  signals: Record<string, unknown>;
}

const INCLUDE_FULL = "adapters_resources,rmm_records,rmm_adapters_resources";
const INCLUDE_MIN = "adapters_resources";
const REL_KEYS = ["adapters-resources", "adapters_resources", "rmm-records", "rmm_records", "rmm-adapters-resources", "rmm_adapters_resources"];
const ATTR_FLAGS = ["psa-integration", "rmm-integration", "sync-active", "synced", "integration-type", "psa-integration-type", "rmm-integration-type"];
const NAME_ATTRS = ["adapter-name", "adapter", "integration-name", "integration-type", "rmm-integration-type", "psa-integration-type", "resource-type", "name"];

function isAdapterType(t: string | undefined): boolean {
  return !!t && /adapters?[-_]?resources?|rmm[-_]?records?/i.test(t);
}

function falsey(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === "") return true;
  if (typeof v === "string") return /^(false|disabled|none|off|inactive|manual)$/i.test(v.trim());
  return false;
}

function relCount(res: RawResource, key: string): number | null {
  const rel = res.relationships?.[key] as { data?: unknown } | undefined;
  if (!rel || !("data" in rel)) return null;
  const d = rel.data;
  if (Array.isArray(d)) return d.length;
  return d === null || d === undefined ? 0 : 1;
}

export function detectConfigSync(doc: RawDoc | null | undefined, includeUsed: string | null): SyncBlock {
  const signals: Record<string, unknown> = { includeUsed };
  const sources = new Set<string>();
  const res = doc && !Array.isArray(doc.data) && isPlainObject(doc.data) ? doc.data : undefined;
  if (!res || !res.id || !isPlainObject(res.attributes)) {
    signals["malformed"] = true;
    return { synced: "unknown", sources: [], signals };
  }

  let positive = false;
  const relCounts: Record<string, number | null> = {};
  for (const k of REL_KEYS) {
    const n = relCount(res, k);
    if (n !== null) {
      relCounts[k] = n;
      if (n > 0) positive = true;
    }
  }
  signals["relationshipCounts"] = relCounts;

  const includedHits: string[] = [];
  for (const inc of doc!.included ?? []) {
    const t = typeof inc?.type === "string" ? inc.type : undefined;
    if (isAdapterType(t) || (t && /adapters?[-_]?resources?[-_]?errors?/i.test(t))) {
      positive = true;
      includedHits.push(t as string);
      const attrs = inc.attributes ?? {};
      let named = false;
      for (const a of NAME_ATTRS) {
        const v = attrs[a];
        if (typeof v === "string" && v.trim() !== "") {
          sources.add(v.trim());
          named = true;
          break;
        }
      }
      if (!named) sources.add(t as string);
    }
  }
  signals["includedAdapterResources"] = includedHits;

  const attrSignals: Record<string, unknown> = {};
  for (const k of ATTR_FLAGS) {
    const v = res.attributes?.[k];
    if (v !== undefined) {
      attrSignals[k] = v;
      if (!falsey(v)) {
        positive = true;
        if (typeof v === "string" && v.trim() !== "" && k !== "sync-active") sources.add(v.trim());
      }
    }
  }
  signals["attributes"] = attrSignals;
  if (positive && sources.size === 0) {
    for (const [k, n] of Object.entries(relCounts)) if (n && n > 0) sources.add(k);
  }

  if (positive) return { synced: true, sources: [...sources], signals };

  const adaptersRel = relCounts["adapters-resources"] ?? relCounts["adapters_resources"];
  const includeWasAccepted = includeUsed !== null;
  if (adaptersRel === 0 && includeWasAccepted) return { synced: false, sources: [], signals };
  signals["reason"] = !includeWasAccepted
    ? "include rejected or not requested"
    : "adapters-resources relationship not present in the response";
  return { synced: "unknown", sources: [], signals };
}

/** Raw configuration read with the sync includes; degrades to a smaller include, then to none. */
export async function readConfigurationRaw(
  client: RawClient,
  id: string
): Promise<{ doc: RawDoc; includeUsed: string | null }> {
  for (const include of [INCLUDE_FULL, INCLUDE_MIN]) {
    try {
      return { doc: await client.getRaw(`/configurations/${id}`, { include }), includeUsed: include };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/\((400|422)\)/.test(msg)) throw e;
    }
  }
  return { doc: await client.getRaw(`/configurations/${id}`), includeUsed: null };
}

const RMM_REL_KEYS = ["rmm-records", "rmm_records", "rmm-adapters-resources", "rmm_adapters_resources"];
const RMM_ATTR_KEYS = ["rmm-integration", "rmm-integration-type"];
const FOREIGN_SOURCE = /rmm|datto|\b(connectwise|halo|syncro|ninja|atera|kaseya|n-?able)/i;

/**
 * True only when the record is positively synced from Autotask PSA and nothing else:
 * a successful relationship include, adapters-resources linkage or an included adapter resource
 * (psa-integration alone does not qualify), both RMM relationship counts present and 0,
 * and NO Datto RMM signal (no rmm-records / rmm-adapters-resources linkage or included
 * resource, no rmm-integration attribute, no source naming RMM, Datto or another PSA/RMM).
 * Unknown or indeterminate sync is never Autotask-only.
 */
export function isAutotaskOnlySync(sync: SyncBlock): boolean {
  if (sync.synced !== true) return false;
  const signals = sync.signals ?? {};
  // The relationship include must have succeeded: without it an absent RMM relationship
  // says nothing, and a record synced from both RMM and PSA could look Autotask-only.
  const includeUsed = signals["includeUsed"];
  if (typeof includeUsed !== "string" || includeUsed === "") return false;
  const counts = (signals["relationshipCounts"] ?? {}) as Record<string, number | null | undefined>;
  // Both RMM relationships must be present and empty (kebab-case or underscore key).
  const rmmCount = (keys: string[]) => keys.map((k) => counts[k]).find((n) => typeof n === "number");
  if (rmmCount(["rmm-records", "rmm_records"]) !== 0) return false;
  if (rmmCount(["rmm-adapters-resources", "rmm_adapters_resources"]) !== 0) return false;
  if (RMM_REL_KEYS.some((k) => (counts[k] ?? 0) > 0)) return false;
  const included = Array.isArray(signals["includedAdapterResources"]) ? (signals["includedAdapterResources"] as string[]) : [];
  if (included.some((t) => /rmm/i.test(t))) return false;
  const attrs = (signals["attributes"] ?? {}) as Record<string, unknown>;
  if (RMM_ATTR_KEYS.some((k) => attrs[k] !== undefined && !falsey(attrs[k]))) return false;
  if (sync.sources.some((s) => FOREIGN_SOURCE.test(s))) return false;
  // psa-integration alone is not enough (documented as unreliable): need adapter linkage.
  return (counts["adapters-resources"] ?? 0) > 0 || (counts["adapters_resources"] ?? 0) > 0 || included.some((t) => isAdapterType(t));
}
