/**
 * What to say after IT Glue answers a write with a 4xx.
 *
 * A 4xx is NOT proof that nothing was written: a PATCH refused with 422 has been seen to leave some
 * of its values on the record, with `updated-at` unmoved. So after a refused update the record is
 * re-read and compared with the read taken before the write, and only that comparison is reported.
 */

const MAX_FIELDS = 20;
const MAX_VALUE = 200;

export function isClientRejection(e: unknown): boolean {
  return /\(4\d\d\)/.test(e instanceof Error ? e.message : String(e));
}

export function shortValue(v: unknown): string {
  const s = JSON.stringify(v ?? null) ?? "null";
  return s.length > MAX_VALUE ? `${s.slice(0, MAX_VALUE)}...` : s;
}

/** `differences` = fields that differ from the read before the write; null = the re-read failed. */
export function describeAfterRejection(differences: string[] | null): string {
  if (differences === null) {
    return "The record could not be re-read, so the outcome is unknown: IT Glue can apply part of a request it refuses. Check the record before retrying.";
  }
  if (differences.length === 0) {
    return "The record was re-read and is unchanged, so nothing was written.";
  }
  const shown = differences.slice(0, MAX_FIELDS).join("; ");
  const more = differences.length > MAX_FIELDS ? `; and ${differences.length - MAX_FIELDS} more` : "";
  return `PARTLY APPLIED: the record was re-read and differs from before the write: ${shown}${more}. Check the record before retrying; its updated_at may not have moved.`;
}

/** Fields that differ between two raw attribute sets. */
export function attributeDifferences(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  return keys
    .filter((k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null))
    .map((k) => `${k}: was ${shortValue(before[k])}, now ${shortValue(after[k])}`);
}

export const REFUSED_CREATE_NOTE =
  "The record was most likely not created, but this was not checked; search IT Glue for it before retrying.";
