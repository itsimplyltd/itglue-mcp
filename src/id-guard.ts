/**
 * Record-id guard.
 *
 * Tool handlers interpolate ids into IT Glue URL paths. An id that is not a
 * plain positive integer (for example one carrying "/", "?" or "#") can change
 * which resource a path names, which would let a request reach a different
 * record than the one the restricted-record checks looked at. Every top-level
 * `id` / `*_id` argument must therefore be a positive integer (as a number or
 * a digit string) before any handler runs.
 *
 * psa_id and rmm_id are external integration identifiers used only as query
 * filters, never in a path, and may legitimately be non-numeric.
 */

const NON_PATH_IDS = new Set(["psa_id", "rmm_id"]);

/** A positive integer as a digit string, or null. */
export function positiveIntId(v: unknown): string | null {
  if (typeof v === "number") {
    return Number.isSafeInteger(v) && v > 0 ? String(v) : null;
  }
  if (typeof v === "string") {
    return /^[1-9]\d{0,15}$/.test(v) ? v : null;
  }
  return null;
}

/** Name of the first id argument that is present but not a positive integer, or null. */
export function invalidIdArgument(args: Record<string, unknown> | undefined): string | null {
  if (!args) return null;
  for (const [key, value] of Object.entries(args)) {
    if (key !== "id" && !key.endsWith("_id")) continue;
    if (NON_PATH_IDS.has(key)) continue;
    // Absent or falsy (0, "") ids are left to each handler's own required/
    // falsy handling; they cannot change which resource a path names.
    if (value === undefined || value === null || value === "" || value === 0) continue;
    if (positiveIntId(value) === null) return key;
  }
  return null;
}
