/**
 * Reads the `confirm` control argument of a guarded write tool.
 *
 * A client that holds an out-of-date copy of a tool's input schema (one that
 * does not declare `confirm`) can send it as the STRING "true" rather than the
 * boolean. Until this helper existed, anything other than the boolean `true`
 * was silently treated as "no confirm" and answered with another preview, which
 * looked to the caller like a confirmed write that did nothing.
 *
 *  - absent, null, false, "false"  -> preview (nothing is written)
 *  - true, "true"                  -> confirm (still subject to the
 *                                     expected_updated_at / preview_token checks)
 *  - anything else                 -> refused outright, nothing is written
 */
export type ConfirmFlag = { confirm: boolean; error?: undefined } | { confirm?: undefined; error: string };

export function readConfirm(args: Record<string, unknown> | undefined): ConfirmFlag {
  const v = args?.["confirm"];
  if (v === undefined || v === null || v === false || v === "false") return { confirm: false };
  if (v === true || v === "true") return { confirm: true };
  return {
    error: `confirm must be true or false, not ${JSON.stringify(v)}; nothing was written`,
  };
}

/** True only for a call that asks to write; used to skip preview-only extras. */
export function isConfirm(args: Record<string, unknown> | undefined): boolean {
  return readConfirm(args).confirm === true;
}
