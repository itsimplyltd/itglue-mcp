/**
 * Shared change card for every IT Glue write tool (MCP Apps, SEP-1865).
 *
 * Preview results (and confirmed results) carry a normalised `_card` object.
 * The ui://itglue/change-card.html app renders it: header, before/after table
 * (or a single line), warnings, and a Confirm button that re-calls the same
 * tool with `confirmArgs`. Hosts without MCP Apps support simply see the extra
 * `_card` key in otherwise unchanged JSON.
 */

export const CHANGE_CARD_RESOURCE_URI = "ui://itglue/change-card.html";

/** Same two meta key forms as the document card, so any MCP Apps host revision finds it. */
export const CHANGE_CARD_META = {
  "ui/resourceUri": CHANGE_CARD_RESOURCE_URI,
  ui: { resourceUri: CHANGE_CARD_RESOURCE_URI },
} as const;

/** Every write tool that carries the card. */
export const CARD_TOOLS = [
  "create_document",
  "publish_document",
  "archive_document",
  "unarchive_document",
  "create_document_section",
  "update_document_section",
  "delete_document_section",
  "create_location",
  "update_location",
  "create_contact",
  "update_contact",
  "create_attachment",
  "archive_configuration",
  "unarchive_configuration",
  "archive_flexible_asset",
  "unarchive_flexible_asset",
  "create_flexible_asset",
  "update_flexible_asset",
  "update_asset_domains",
  "update_asset_links",
  "update_configuration",
  "create_configuration",
  "create_related_items",
  "create_configuration_interface",
  "update_configuration_interface",
  "delete_configuration_interface",
] as const;

export type CardAction = "create" | "update" | "archive" | "unarchive" | "publish" | "delete";

export interface CardChange {
  field: string;
  label: string;
  before: string | null;
  after: string | null;
}

export interface CardResult {
  written: boolean;
  verified: boolean | null;
  differences: string[];
  id?: string | null;
}

/** Mirror of ChangeCard in ui/change-card-render.ts, keep in sync. */
export interface ChangeCard {
  action: CardAction;
  entityType: string;
  recordName: string | null;
  recordUrl: string | null;
  changes: CardChange[];
  warnings: string[];
  /** Exact arguments to re-call the same tool with confirm=true; null when none can be offered. */
  confirmArgs: Record<string, unknown> | null;
  /** One-line description for actions that have no field table (archive, publish, delete). */
  summary?: string;
  /** Name of the tool that produced this card; stamped by the server. */
  tool?: string;
  /** Present on the result of a confirmed write. */
  result?: CardResult;
}

/** Above this size the card does not carry confirmArgs (e.g. a large base64 attachment). */
export const CONFIRM_ARGS_MAX_BYTES = 64 * 1024;

export function fmtValue(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export function change(field: string, before: unknown, after: unknown, label?: string): CardChange {
  return { field, label: label ?? field.replace(/[_-]+/g, " "), before: fmtValue(before), after: fmtValue(after) };
}

/** Returns the confirm args, or null (plus a warning) when they are too large to carry in the card. */
export function boundedConfirmArgs(
  args: Record<string, unknown> | null,
  warnings: string[]
): Record<string, unknown> | null {
  if (!args) return null;
  if (JSON.stringify(args).length > CONFIRM_ARGS_MAX_BYTES) {
    warnings.push(
      "The arguments are too large for the card's Confirm button; ask the assistant to re-call the tool with confirm=true."
    );
    return null;
  }
  return args;
}

export function previewBody(
  card: ChangeCard,
  fields: Record<string, unknown>,
  note: string
): Record<string, unknown> {
  return { preview: true, written: false, ...fields, note, _card: card };
}

/** Pull a string attribute out of a raw JSON:API resource. */
export function attrOf(res: { attributes?: Record<string, unknown> } | undefined, key: string): string | null {
  const v = res?.attributes?.[key];
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : null;
}

export function cardFor(
  action: CardAction,
  entityType: string,
  recordName: string | null,
  recordUrl: string | null,
  changes: CardChange[],
  warnings: string[],
  confirmArgs: Record<string, unknown> | null,
  summary?: string
): ChangeCard {
  return {
    action,
    entityType,
    recordName,
    recordUrl,
    changes,
    warnings,
    confirmArgs: boundedConfirmArgs(confirmArgs, warnings),
    ...(summary ? { summary } : {}),
  };
}

/** Card for the result of a confirmed write. */
export function doneCard(card: ChangeCard, result: CardResult): ChangeCard {
  return { ...card, confirmArgs: null, result };
}

/**
 * Stamp the producing tool's name onto `_card.tool` so the card app knows which
 * tool to call back on Confirm. Handles plain JSON results and the
 * "<label>\n{json}" form used for verification failures; anything else is left alone.
 */
export function stampCardTool(
  toolName: string,
  result: { content?: Array<{ type: string; text?: string }>; isError?: boolean }
): void {
  if (!(CARD_TOOLS as readonly string[]).includes(toolName) || !Array.isArray(result.content)) return;
  for (const item of result.content) {
    if (item.type !== "text" || typeof item.text !== "string") continue;
    const text = item.text;
    const cut = text.startsWith("{") ? 0 : text.lastIndexOf("\n{") + 1;
    if (text.startsWith("{") === false && cut === 0) continue;
    try {
      const body = JSON.parse(text.slice(cut)) as { _card?: Record<string, unknown> };
      if (body && typeof body === "object" && body._card && typeof body._card === "object") {
        body._card = { ...body._card, tool: toolName };
        item.text = text.slice(0, cut) + JSON.stringify(body, null, 2);
      }
    } catch {
      /* not a card result */
    }
  }
}
