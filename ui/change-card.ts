/**
 * Iframe bridge for the shared IT Glue change card (MCP Apps, SEP-1865).
 *
 * Receives a write tool's result from the host, renders its `_card`, and on
 * Confirm calls the SAME tool back through the host (app.callServerTool, the
 * ext-apps app->host tool call) with the card's confirmArgs, then renders the
 * result, including the verification outcome.
 */
import { App } from "@modelcontextprotocol/ext-apps";
import { cardFromText, renderCard, renderError, type ChangeCard } from "./change-card-render";

interface Brand {
  primaryColor?: string;
  accentColor?: string;
  bg?: string;
  text?: string;
}
declare global {
  interface Window {
    __BRAND__?: Brand;
  }
}

const brand: Brand = window.__BRAND__ ?? {};
{
  const style = document.documentElement.style;
  if (brand.primaryColor) style.setProperty("--brand-primary", brand.primaryColor);
  if (brand.accentColor) style.setProperty("--brand-accent", brand.accentColor);
  if (brand.bg) style.setProperty("--brand-bg", brand.bg);
  if (brand.text) style.setProperty("--brand-text", brand.text);
}

const app = new App({ name: "IT Glue Change Card", version: "1.0.0" });
const root = document.getElementById("root") as HTMLElement;
let toolName: string | undefined;

type ToolResult = { content?: Array<{ type: string; text?: string }>; isError?: boolean };

function draw(card: ChangeCard): void {
  renderCard(document, root, card, confirm);
}

function show(result: ToolResult): void {
  const text = (result.content ?? []).find((c) => c.type === "text")?.text ?? "";
  const card = cardFromText(text);
  if (card) {
    if (card.tool) toolName = card.tool;
    draw(card);
  } else if (result.isError && text) {
    renderError(document, root, text);
  }
}

async function confirm(args: Record<string, unknown>): Promise<void> {
  const name = toolName ?? (app.getHostContext()?.toolInfo?.tool?.name as string | undefined);
  if (!name) throw new Error("the host did not say which tool produced this card");
  const result = (await app.callServerTool({ name, arguments: args })) as ToolResult;
  show(result);
}

// Must be set before connect() so the initial tool-result isn't missed.
app.ontoolresult = (result: ToolResult) => show(result);

app.connect();
