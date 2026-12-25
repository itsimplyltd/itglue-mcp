/**
 * What to say after IT Glue answers a write with a 4xx.
 *
 * A 4xx is NOT proof that nothing was written: a PATCH refused with 422 has been seen to leave some
 * of its values on the record, with `updated-at` unmoved. So after a refused update the record is
 * re-read and compared with the read taken before the write, and only that comparison is reported.
 */

import { RESTRICTED_MESSAGE } from "./restricted.js";

const MAX_FIELDS = 20;
const MAX_VALUE = 200;

export function isClientRejection(e: unknown): boolean {
  return /\(4\d\d\)/.test(e instanceof Error ? e.message : String(e));
}

export function shortValue(v: unknown): string {
  const s = JSON.stringify(v ?? null) ?? "null";
  return s.length > MAX_VALUE ? `${s.slice(0, MAX_VALUE)}...` : s;
}

export interface Difference {
  text: string;
  /** applied: requested, and now holds that value. altered: requested, but holds another value. other: not requested. */
  kind: "applied" | "altered" | "other";
}

/**
 * What the action's own check says about the re-read:
 * met: it failed before the write and passes now. notMet: it still fails.
 * blind: it already passed before the write (or cannot tell), so it proves nothing either way.
 */
export type ActionCheck = "met" | "notMet" | "blind";

/** What the re-read after a refusal showed. "restricted" and "unreadable" never carry any value. */
export type AfterRejection = Difference[] | "restricted" | "unreadable";

const listed = (d: Difference[]) =>
  d.slice(0, MAX_FIELDS).map((x) => x.text).join("; ") + (d.length > MAX_FIELDS ? `; and ${d.length - MAX_FIELDS} more` : "");

/**
 * Says only what the comparison shows. It cannot tell who changed a field, so a requested value that
 * is now present is "possibly applied", and a field nobody requested may be someone else's edit.
 */
export function describeAfterRejection(after: AfterRejection, check: ActionCheck = "notMet"): string {
  if (after === "restricted") {
    return `${RESTRICTED_MESSAGE} It became restricted during this call, so the outcome is unknown; check the record in IT Glue.`;
  }
  if (after === "unreadable") {
    return "The record could not be re-read, so the outcome is unknown: IT Glue can apply part of a request it refuses. Check the record before retrying.";
  }
  if (after.length === 0) {
    if (check === "blind") {
      return "The fields this tool can read are unchanged, but they would look the same either way, so the outcome is unknown. Check the record before retrying.";
    }
    return "The record was re-read and is unchanged, so nothing was written.";
  }
  const tail = "Check the record before retrying; its updated_at may not have moved.";
  const applied = after.filter((d) => d.kind === "applied");
  // No field could be matched by value (archive and publish list none, long text is shortened).
  if (check === "met" && applied.length === 0) {
    return `POSSIBLY APPLIED: the record now shows the requested change, although IT Glue refused it. Changed since the read before the write: ${listed(after)}. ${tail}`;
  }
  const altered = after.filter((d) => d.kind === "altered");
  const other = after.filter((d) => d.kind === "other");
  return [
    applied.length > 0 ? `POSSIBLY PARTLY APPLIED: these fields now hold the requested value: ${listed(applied)}.` : "",
    altered.length > 0 ? `Requested fields that changed, but not to exactly the requested value: ${listed(altered)}.` : "",
    other.length > 0 ? `Also changed since the read before the write, possibly by someone else: ${listed(other)}.` : "",
    tail,
  ].filter(Boolean).join(" ");
}

/**
 * Fields that differ between two raw attribute sets, ignoring updated-at (on its own it says nothing
 * about which field changed). `kindOf` says how a changed field relates to the request.
 */
export function attributeDifferences(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  kindOf: (key: string, now: unknown) => Difference["kind"]
): Difference[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => k !== "updated-at");
  return keys
    .filter((k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null))
    .map((k) => ({ text: `${k}: was ${shortValue(before[k])}, now ${shortValue(after[k])}`, kind: kindOf(k, after[k]) }));
}

export const REFUSED_CREATE_NOTE =
  "The record was most likely not created, but this was not checked; search IT Glue for it before retrying.";
