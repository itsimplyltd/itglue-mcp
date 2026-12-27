/**
 * Pure renderer for the shared IT Glue change card (MCP Apps, SEP-1865).
 *
 * Every piece of IT Glue text (record names, field values, warnings, errors) is
 * untrusted, user-entered data. Rendering therefore uses DOM construction only:
 * strings are appended as text nodes, never parsed as HTML (no innerHTML,
 * insertAdjacentHTML, outerHTML or document.write anywhere in this file).
 * Textbox fields hold HTML in IT Glue; the card shows that HTML as text.
 */

export type CardAction = "create" | "update" | "archive" | "unarchive" | "publish" | "delete";

/** Mirror of ChangeCard in src/write-card.ts, keep in sync. */
export interface ChangeCard {
  action: CardAction;
  entityType: string;
  recordName: string | null;
  recordUrl: string | null;
  changes: Array<{ field: string; label: string; before: string | null; after: string | null }>;
  warnings: string[];
  confirmArgs: Record<string, unknown> | null;
  summary?: string;
  tool?: string;
  result?: { written: boolean; verified: boolean | null; differences: string[]; id?: string | null };
}

/** The guarded write tools the Confirm button may call. Keep in sync with CARD_TOOLS in src/write-card.ts. */
export const GUARDED_WRITE_TOOLS: readonly string[] = [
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
];

/**
 * Tool name to call on Confirm. It comes ONLY from the host's toolInfo (the tool
 * the host says produced this result), never from the payload, and must be a
 * guarded write tool. Throws otherwise.
 */
export function resolveConfirmTool(hostToolName: unknown): string {
  if (typeof hostToolName !== "string" || hostToolName === "") {
    throw new Error("the host did not say which tool produced this card; refusing to call anything");
  }
  if (!GUARDED_WRITE_TOOLS.includes(hostToolName)) {
    throw new Error("refusing to call a tool that is not a guarded write tool");
  }
  return hostToolName;
}

export type Confirm = (args: Record<string, unknown>) => Promise<void> | void;

const ACTION_LABEL: Record<string, string> = {
  create: "Create",
  update: "Update",
  archive: "Archive",
  unarchive: "Unarchive",
  publish: "Publish",
  delete: "Delete",
};

function el(doc: Document, tag: string, className = "", ...children: Array<Node | string | null | undefined>): HTMLElement {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  for (const child of children) {
    if (child === null || child === undefined) continue;
    node.append(child); // strings become text nodes, never markup
  }
  return node;
}

/** Only plain https links are made clickable; anything else shows as text. */
function safeHttps(url: string | null): string | null {
  return url && /^https:\/\/[^\s"'<>]+$/i.test(url) ? url : null;
}

/** Parse a tool-result text block into a card: plain JSON, or "<label>\n{json}". */
export function cardFromText(raw: string): ChangeCard | null {
  // Results may be wrapped as <itglue-data>\n...\n</itglue-data> plus a trailing note.
  const m = /^<itglue-data>\n([\s\S]*)\n<\/itglue-data>(?:\n\n[\s\S]*)?$/.exec(raw);
  const text = m ? m[1] : raw;
  const tryParse = (t: string): ChangeCard | null => {
    try {
      const card = (JSON.parse(t) as { _card?: ChangeCard })?._card;
      return card && typeof card.action === "string" && Array.isArray(card.changes) ? card : null;
    } catch {
      return null;
    }
  };
  const cut = text.lastIndexOf("\n{");
  return tryParse(text) ?? (cut >= 0 ? tryParse(text.slice(cut + 1)) : null);
}

export function renderError(doc: Document, root: HTMLElement, message: string): void {
  root.replaceChildren(
    el(doc, "div", "card", el(doc, "div", "card__bar card__bar--bad"), el(doc, "div", "card__body", el(doc, "div", "banner banner--bad", message)))
  );
}

export function renderCard(doc: Document, root: HTMLElement, card: ChangeCard, onConfirm: Confirm): void {
  const title = `${ACTION_LABEL[card.action] ?? card.action} ${card.entityType}`;
  const href = safeHttps(card.recordUrl);
  let nameNode: Node | null = null;
  if (card.recordName) {
    if (href) {
      const a = el(doc, "a", "name", card.recordName);
      a.setAttribute("href", href);
      a.setAttribute("target", "_blank");
      a.setAttribute("rel", "noopener noreferrer");
      nameNode = a;
    } else {
      nameNode = el(doc, "span", "name", card.recordName);
    }
  }
  const header = el(doc, "h1", "", title, nameNode ? ": " : null, nameNode);

  const body = el(doc, "div", "card__body", header);

  if (card.result) {
    const r = card.result;
    const cls = r.verified === true ? "banner banner--ok" : "banner banner--bad";
    const msg =
      r.verified === true
        ? "Written and verified."
        : r.verified === false
          ? `Written, but verification found differences: ${r.differences.join("; ")}`
          : "Written; the record could not be re-read to verify.";
    body.append(el(doc, "div", cls, msg));
  } else {
    body.append(el(doc, "div", "banner banner--preview", "Preview only. Nothing has been written."));
  }

  if (card.summary) body.append(el(doc, "p", "summary", card.summary));

  if (card.changes.length > 0) {
    const table = el(doc, "table", "changes");
    table.append(
      el(doc, "thead", "", el(doc, "tr", "", el(doc, "th", "", "Field"), el(doc, "th", "", "Before"), el(doc, "th", "", "After")))
    );
    const tbody = el(doc, "tbody");
    for (const c of card.changes) {
      const cell = (v: string | null) => (v === null ? el(doc, "td", "empty", "(empty)") : el(doc, "td", "val", v));
      tbody.append(el(doc, "tr", "", el(doc, "td", "field", c.label || c.field), cell(c.before), cell(c.after)));
    }
    table.append(tbody);
    body.append(table);
  }

  if (card.warnings.length > 0) {
    const ul = el(doc, "ul", "warnings");
    for (const w of card.warnings) ul.append(el(doc, "li", "", w));
    body.append(ul);
  }

  if (!card.result && card.confirmArgs) {
    const args = card.confirmArgs;
    const status = el(doc, "div", "status");
    const btn = el(doc, "button", "confirm", "Confirm");
    btn.setAttribute("type", "button");
    btn.addEventListener("click", () => {
      (btn as HTMLButtonElement).disabled = true;
      status.textContent = "Writing...";
      Promise.resolve()
        .then(() => onConfirm(args))
        .catch((e: unknown) => {
          (btn as HTMLButtonElement).disabled = false;
          status.textContent = `Failed: ${e instanceof Error ? e.message : String(e)}`;
        });
    });
    body.append(el(doc, "div", "actions", btn, status));
  } else if (!card.result) {
    body.append(el(doc, "p", "hint", "No Confirm button is available for this preview. Ask the assistant to re-call the tool with confirm=true."));
  }

  root.replaceChildren(el(doc, "div", "card", el(doc, "div", "card__bar"), body));
}
