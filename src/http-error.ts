/**
 * Typed IT Glue HTTP failure. `message` keeps the full vendor text for existing callers; code that
 * reports a failure to a user must read only `status` and `titles` (never the message, body or detail).
 */
export class ItGlueHttpError extends Error {
  constructor(message: string, readonly status: number, readonly titles: string[]) {
    super(message);
    this.name = "ItGlueHttpError";
  }
}

/** The JSON:API `errors[].title` values of a response body; empty if the body is not JSON or has none. */
export function titlesFromBody(body: unknown): string[] {
  let doc: unknown = body;
  if (typeof body === "string") {
    try { doc = JSON.parse(body); } catch { return []; }
  }
  const errors = (doc as { errors?: unknown } | null)?.errors;
  if (!Array.isArray(errors)) return [];
  return errors.map((e) => (e as { title?: unknown } | null)?.title).filter((t): t is string => typeof t === "string" && t !== "");
}

/** A safe, bounded description of a failed read: HTTP status and up to 3 titles only. */
export function describeReadFailure(e: unknown): string {
  const status = (e as { status?: unknown } | null)?.status;
  if (typeof status !== "number") return "network error";
  const titles = (e as { titles?: unknown }).titles;
  const shown = (Array.isArray(titles) ? titles : [])
    .filter((t): t is string => typeof t === "string")
    .slice(0, 3)
    .map((t) => ` "${t.length > 80 ? `${t.slice(0, 80)}...` : t}"`);
  return `HTTP ${status}${shown.join(",")}`;
}
