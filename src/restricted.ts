/**
 * Restricted-record guard.
 *
 * IT Glue lets an organisation mark individual records as `restricted` (visible
 * only to certain users). The API key this server uses is account-wide and
 * ignores that per-user restriction, so without a guard every restricted
 * record would be readable and writable by every caller. Until per-user access
 * can be checked, this server hides restricted records from everyone and
 * refuses reads and writes that target one. It fails closed.
 *
 * Rules:
 *  - Only an explicit `restricted: true` hides a record. A missing flag means
 *    "not restricted".
 *  - Lists/searches: restricted items are dropped (from `data` and `included`),
 *    a top-level `_hidden_restricted` count is added, pagination meta is left
 *    as the API sent it.
 *  - Single-record reads: refused, with none of the record's fields returned.
 *  - Child data (sections, attachments, ...) whose own records carry no flag:
 *    the parent is looked up first and the call is refused if the parent is
 *    restricted, or if the lookup fails.
 *  - Writes: refused before anything is sent.
 *
 * Both response shapes are handled: raw JSON:API (`data[].attributes.restricted`)
 * and this server's flattened camelCase shape (`data[].restricted`).
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export const RESTRICTED_MESSAGE =
  "This record is restricted in IT Glue and cannot be shown or changed through this connector.";

/** Minimal client surface the parent check needs. */
export interface RawReader {
  getRaw(path: string, params?: Record<string, unknown>): Promise<unknown>;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** True only when the item carries an explicit `restricted: true` (flattened or JSON:API). */
export function isRestrictedItem(item: unknown): boolean {
  if (!isObject(item)) return false;
  if (item["restricted"] === true) return true;
  const attrs = item["attributes"];
  return isObject(attrs) && attrs["restricted"] === true;
}

/** True when a raw JSON:API document (or flattened record) is, or has as primary data, a restricted record. */
export function rawDocIsRestricted(doc: unknown): boolean {
  if (!isObject(doc)) return false;
  if (isRestrictedItem(doc)) return true;
  const data = doc["data"];
  if (Array.isArray(data)) return data.some(isRestrictedItem);
  return isRestrictedItem(data);
}

export function restrictedRefusal(message: string = RESTRICTED_MESSAGE): CallToolResult {
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

/**
 * Look up a parent record and refuse if it is restricted. Fails closed: if the
 * lookup errors, the call is refused. Returns null when the parent is clear.
 */
export async function parentRestrictionRefusal(
  client: RawReader,
  parentPath: string
): Promise<CallToolResult | null> {
  let doc: unknown;
  try {
    doc = await client.getRaw(parentPath);
  } catch {
    return restrictedRefusal(
      "The parent record could not be checked for IT Glue restrictions, so this call was refused. Nothing was changed."
    );
  }
  if (rawDocIsRestricted(doc)) {
    return restrictedRefusal(
      "The parent record is restricted in IT Glue, so its contents cannot be shown or changed through this connector."
    );
  }
  return null;
}

interface Filtered {
  value: unknown;
  hidden: number;
  refuse: boolean;
}

/** Filter one parsed JSON payload. */
export function filterRestrictedPayload(payload: unknown): Filtered {
  if (Array.isArray(payload)) {
    const kept = payload.filter((i) => !isRestrictedItem(i));
    const hidden = payload.length - kept.length;
    return hidden > 0
      ? { value: { _hidden_restricted: hidden, data: kept }, hidden, refuse: false }
      : { value: payload, hidden: 0, refuse: false };
  }
  if (!isObject(payload)) return { value: payload, hidden: 0, refuse: false };
  if (isRestrictedItem(payload)) return { value: payload, hidden: 0, refuse: true };

  const out: Record<string, unknown> = { ...payload };
  let hidden = 0;
  const data = payload["data"];
  if (Array.isArray(data)) {
    const kept = data.filter((i) => !isRestrictedItem(i));
    hidden += data.length - kept.length;
    out["data"] = kept;
  } else if (isRestrictedItem(data)) {
    return { value: payload, hidden: 0, refuse: true };
  }
  const included = payload["included"];
  if (Array.isArray(included)) {
    const kept = included.filter((i) => !isRestrictedItem(i));
    hidden += included.length - kept.length;
    out["included"] = kept;
  }
  if (hidden > 0) {
    out["_hidden_restricted"] = hidden;
    return { value: out, hidden, refuse: false };
  }
  return { value: payload, hidden: 0, refuse: false };
}

/** Split a tool text into optional note prefix + JSON payload (notes are joined with a blank line). */
function parseToolText(text: string): { prefix: string; json: unknown } | null {
  try {
    return { prefix: "", json: JSON.parse(text) };
  } catch {
    /* fall through to prefixed form */
  }
  let idx = text.indexOf("\n\n");
  while (idx !== -1) {
    const rest = text.slice(idx + 2);
    if (/^\s*[{[]/.test(rest)) {
      try {
        return { prefix: text.slice(0, idx + 2), json: JSON.parse(rest) };
      } catch {
        /* try the next blank line */
      }
    }
    idx = text.indexOf("\n\n", idx + 2);
  }
  return null;
}

const RESTRICTED_TRUE_TEXT = /"restricted"\s*:\s*true/;

/**
 * Central filter: run on every successful tool result before it is returned.
 * Drops restricted list items, refuses restricted single records, and refuses
 * any text it cannot parse that still shows an explicit restricted flag.
 */
export function applyRestrictedFilter(result: CallToolResult): CallToolResult {
  if (result.isError) return result;
  if (!Array.isArray(result.content)) return result;
  const content: CallToolResult["content"] = [];
  for (const item of result.content) {
    if (item.type !== "text") {
      content.push(item);
      continue;
    }
    const parsed = parseToolText(item.text);
    if (!parsed) {
      if (RESTRICTED_TRUE_TEXT.test(item.text)) return restrictedRefusal();
      content.push(item);
      continue;
    }
    const f = filterRestrictedPayload(parsed.json);
    if (f.refuse) return restrictedRefusal();
    content.push(f.hidden > 0 ? { ...item, text: parsed.prefix + JSON.stringify(f.value, null, 2) } : item);
  }
  return { ...result, content };
}
