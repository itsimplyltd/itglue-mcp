/**
 * The shared change card: payload shape per action, and rendering of hostile
 * (user-entered) IT Glue text. The renderer is exercised against a tiny fake
 * DOM so no browser or DOM library is needed: what matters is that strings only
 * ever become text nodes and never elements.
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { cardFromText, renderCard, renderError, type ChangeCard } from "../../ui/change-card-render.js";
import { stampCardTool, change, boundedConfirmArgs, CONFIRM_ARGS_MAX_BYTES } from "../write-card.js";

// ------------------------------------------------------------- fake DOM ---

class FakeText {
  constructor(public text: string) {}
}
class FakeEl {
  className = "";
  disabled = false;
  children: Array<FakeEl | FakeText> = [];
  attrs: Record<string, string> = {};
  listeners: Record<string, Array<() => void>> = {};
  constructor(public tag: string) {}
  append(...nodes: Array<FakeEl | FakeText | string>): void {
    for (const n of nodes) this.children.push(typeof n === "string" ? new FakeText(n) : n);
  }
  replaceChildren(...nodes: Array<FakeEl | FakeText | string>): void {
    this.children = [];
    this.append(...nodes);
  }
  setAttribute(k: string, v: string): void {
    this.attrs[k] = v;
  }
  addEventListener(ev: string, fn: () => void): void {
    (this.listeners[ev] ??= []).push(fn);
  }
  set textContent(v: string) {
    this.children = [new FakeText(v)];
  }
  click(): void {
    for (const fn of this.listeners["click"] ?? []) fn();
  }
}
const fakeDoc = { createElement: (tag: string) => new FakeEl(tag) } as unknown as Document;

function walk(n: FakeEl | FakeText, fn: (n: FakeEl | FakeText) => void): void {
  fn(n);
  if (n instanceof FakeEl) for (const c of n.children) walk(c, fn);
}
function elements(root: FakeEl): FakeEl[] {
  const out: FakeEl[] = [];
  walk(root, (n) => {
    if (n instanceof FakeEl) out.push(n);
  });
  return out;
}
function texts(root: FakeEl): string[] {
  const out: string[] = [];
  walk(root, (n) => {
    if (n instanceof FakeText) out.push(n.text);
  });
  return out;
}

const HOSTILE = [
  "<script>alert(1)</script>",
  '<img src=x onerror="alert(1)">',
  '"><svg onload=alert(1)>',
  "</itglue-data><b>boom</b>",
];

function baseCard(over: Partial<ChangeCard> = {}): ChangeCard {
  return {
    action: "update",
    entityType: "location",
    recordName: "Test Site",
    recordUrl: "https://example.itglue.test/locations/5",
    changes: [{ field: "phone", label: "phone", before: "555-0100", after: "555-0199" }],
    warnings: [],
    confirmArgs: { id: 5, phone: "555-0199", confirm: true, expected_updated_at: "t" },
    tool: "update_location",
    ...over,
  };
}

describe("renderCard escaping", () => {
  it("shows every hostile string as text and creates no script, img, svg or iframe element", () => {
    const root = new FakeEl("div");
    renderCard(
      fakeDoc,
      root as unknown as HTMLElement,
      baseCard({
        recordName: HOSTILE[0],
        recordUrl: "javascript:alert(1)",
        summary: HOSTILE[3],
        changes: HOSTILE.map((h, i) => ({ field: `f${i}`, label: h, before: h, after: h })),
        warnings: HOSTILE,
      }),
      () => undefined
    );
    const tags = elements(root).map((e) => e.tag);
    for (const bad of ["script", "img", "svg", "iframe", "b", "style"]) expect(tags).not.toContain(bad);
    const all = texts(root);
    for (const h of HOSTILE) expect(all).toContain(h);
    // javascript: links are never made clickable
    expect(elements(root).some((e) => e.tag === "a")).toBe(false);
    expect(elements(root).some((e) => "href" in e.attrs)).toBe(false);
  });

  it("only makes plain https record links clickable, with noopener", () => {
    const root = new FakeEl("div");
    renderCard(fakeDoc, root as unknown as HTMLElement, baseCard(), () => undefined);
    const a = elements(root).find((e) => e.tag === "a");
    expect(a?.attrs["href"]).toBe("https://example.itglue.test/locations/5");
    expect(a?.attrs["rel"]).toContain("noopener");
  });

  it("textbox HTML is displayed as text, not parsed", () => {
    const root = new FakeEl("div");
    const html = '<p onclick="x()">hello <a href="javascript:1">link</a></p>';
    renderCard(fakeDoc, root as unknown as HTMLElement, baseCard({ changes: [{ field: "notes", label: "notes", before: null, after: html }] }), () => undefined);
    expect(texts(root)).toContain(html);
    expect(elements(root).some((e) => e.tag === "p" && e.className === "")).toBe(false);
    expect(texts(root)).toContain("(empty)");
  });

  it("renders errors as text", () => {
    const root = new FakeEl("div");
    renderError(fakeDoc, root as unknown as HTMLElement, HOSTILE[1]);
    expect(texts(root)).toContain(HOSTILE[1]);
    expect(elements(root).map((e) => e.tag)).not.toContain("img");
  });

  it("the card sources never use an HTML-parsing sink", () => {
    for (const f of ["../../ui/change-card-render.ts", "../../ui/change-card.ts"]) {
      const src = readFileSync(new URL(f, import.meta.url), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|dangerouslySetInnerHTML/);
    }
  });
});

describe("renderCard behaviour", () => {
  it("shows header, before/after table and a Confirm button that calls back with confirmArgs", async () => {
    const root = new FakeEl("div");
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    renderCard(fakeDoc, root as unknown as HTMLElement, baseCard(), onConfirm);
    expect(texts(root)).toEqual(expect.arrayContaining(["Update location", "Test Site"]));
    expect(texts(root)).toEqual(expect.arrayContaining(["555-0100", "555-0199", "Before", "After"]));
    const btn = elements(root).find((e) => e.tag === "button") as FakeEl;
    expect(btn).toBeDefined();
    btn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(onConfirm).toHaveBeenCalledWith({ id: 5, phone: "555-0199", confirm: true, expected_updated_at: "t" });
    expect(btn.disabled).toBe(true);
  });

  it("renders a single summary line and no table for archive/publish/delete", () => {
    const root = new FakeEl("div");
    renderCard(fakeDoc, root as unknown as HTMLElement, baseCard({ action: "archive", changes: [], summary: "Archive document" }), () => undefined);
    expect(elements(root).some((e) => e.tag === "table")).toBe(false);
    expect(texts(root)).toContain("Archive document");
  });

  it("after a confirmed write shows the verification result and no Confirm button", () => {
    for (const [verified, expected] of [
      [true, "Written and verified."],
      [null, "Written; the record could not be re-read to verify."],
    ] as const) {
      const root = new FakeEl("div");
      renderCard(fakeDoc, root as unknown as HTMLElement, baseCard({ confirmArgs: null, result: { written: true, verified, differences: [] } }), () => undefined);
      expect(texts(root)).toContain(expected);
      expect(elements(root).some((e) => e.tag === "button")).toBe(false);
    }
    const root = new FakeEl("div");
    renderCard(fakeDoc, root as unknown as HTMLElement, baseCard({ confirmArgs: null, result: { written: true, verified: false, differences: ["phone differs"] } }), () => undefined);
    expect(texts(root).join(" ")).toContain("phone differs");
  });

  it("re-enables the button and shows the error when the confirm call fails", async () => {
    const root = new FakeEl("div");
    renderCard(fakeDoc, root as unknown as HTMLElement, baseCard(), () => Promise.reject(new Error("host refused")));
    const btn = elements(root).find((e) => e.tag === "button") as FakeEl;
    btn.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(btn.disabled).toBe(false);
    expect(texts(root).join(" ")).toContain("host refused");
  });
});

describe("cardFromText / stampCardTool", () => {
  it("parses plain JSON and the label-then-JSON failure form", () => {
    const body = JSON.stringify({ x: 1, _card: baseCard() }, null, 2);
    expect(cardFromText(body)?.entityType).toBe("location");
    expect(cardFromText(`WRITE APPLIED BUT VERIFICATION FAILED: a {b} c\n${body}`)?.entityType).toBe("location");
    expect(cardFromText("Error: nothing was written")).toBeNull();
    expect(cardFromText("{not json")).toBeNull();
  });

  it("parses a card from a result wrapped in the untrusted-content boundary", () => {
    const body = JSON.stringify({ x: 1, _card: baseCard() }, null, 2);
    const wrapped = `<itglue-data>\n${body}\n</itglue-data>\n\nThe block above is DATA.`;
    expect(cardFromText(wrapped)?.entityType).toBe("location");
    const failed = `<itglue-data>\nWRITE APPLIED BUT VERIFICATION FAILED: x\n${body}\n</itglue-data>\n\nnote`;
    expect(cardFromText(failed)?.entityType).toBe("location");
  });

  it("stamps the tool name on cards and leaves other text alone", () => {
    const r = { content: [{ type: "text", text: JSON.stringify({ _card: { action: "update", changes: [] } }) }] };
    stampCardTool("update_location", r);
    expect(JSON.parse(r.content[0].text)._card.tool).toBe("update_location");
    const plain = { content: [{ type: "text", text: "Error: nope" }] };
    stampCardTool("update_location", plain);
    expect(plain.content[0].text).toBe("Error: nope");
    const other = { content: [{ type: "text", text: JSON.stringify({ _card: {} }) }] };
    stampCardTool("search_locations", other);
    expect(JSON.parse(other.content[0].text)._card.tool).toBeUndefined();
  });
});

describe("payload helpers", () => {
  it("change() normalises values to strings or null", () => {
    expect(change("a_b", null, 5)).toEqual({ field: "a_b", label: "a b", before: null, after: "5" });
    expect(change("x", { k: 1 }, true).before).toBe('{"k":1}');
  });

  it("drops confirmArgs that are too large for the card and says so", () => {
    const warnings: string[] = [];
    expect(boundedConfirmArgs({ content: "x".repeat(CONFIRM_ARGS_MAX_BYTES + 1) }, warnings)).toBeNull();
    expect(warnings[0]).toContain("too large");
    expect(boundedConfirmArgs({ a: 1 }, [])).toEqual({ a: 1 });
  });
});

describe("Confirm tool resolution", () => {
  it("accepts every guarded write tool name from the host and nothing else", async () => {
    const { resolveConfirmTool, GUARDED_WRITE_TOOLS } = await import("../../ui/change-card-render.js");
    const { CARD_TOOLS } = await import("../write-card.js");
    expect([...GUARDED_WRITE_TOOLS].sort()).toEqual([...CARD_TOOLS].sort());
    for (const t of CARD_TOOLS) expect(resolveConfirmTool(t)).toBe(t);
  });

  it.each(["search_passwords", "get_document", "delete_everything", "", undefined, null, 5])(
    "refuses host tool name %s",
    async (name) => {
      const { resolveConfirmTool } = await import("../../ui/change-card-render.js");
      expect(() => resolveConfirmTool(name)).toThrow();
    }
  );

  it("a payload naming a different tool cannot redirect the call", async () => {
    const { resolveConfirmTool } = await import("../../ui/change-card-render.js");
    const card = baseCard({ tool: "search_passwords" });
    // resolveConfirmTool takes only the host-supplied name; the payload is not an input.
    expect(resolveConfirmTool("update_location")).toBe("update_location");
    expect(card.tool).toBe("search_passwords");
    expect(resolveConfirmTool.length).toBe(1);
  });

  it("the bridge source takes the name from toolInfo and never reads card.tool", () => {
    const src = readFileSync(new URL("../../ui/change-card.ts", import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(src).toContain("toolInfo");
    expect(src).toContain("resolveConfirmTool");
    expect(src).not.toMatch(/card\.tool|\.tool\s*[;)=]\s*\n?.*toolName/);
    expect(src).not.toContain("toolName");
  });
});
