/**
 * Restricted-record guard (src/restricted.ts and its wiring).
 *
 * The API key is account-wide and ignores IT Glue's per-user restrictions, so
 * records flagged `restricted: true` are hidden from every caller. All names and
 * ids here are invented.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../mcp-server.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  applyRestrictedFilter,
  filterRestrictedPayload,
  isRestrictedItem,
  parentRestrictionRefusal,
  rawDocIsRestricted,
} from "../restricted.js";

const textResult = (text: string, isError = false): CallToolResult => ({
  content: [{ type: "text", text }],
  ...(isError ? { isError: true } : {}),
});
const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0].text;
const isErr = (r: unknown) => (r as { isError?: boolean }).isError === true;

describe("isRestrictedItem / rawDocIsRestricted", () => {
  it("only an explicit true counts", () => {
    expect(isRestrictedItem({ restricted: true })).toBe(true);
    expect(isRestrictedItem({ attributes: { restricted: true } })).toBe(true);
    expect(isRestrictedItem({ restricted: false })).toBe(false);
    expect(isRestrictedItem({ restricted: "true" })).toBe(false);
    expect(isRestrictedItem({ restricted: 1 })).toBe(false);
    expect(isRestrictedItem({ attributes: { name: "x" } })).toBe(false);
    expect(isRestrictedItem(null)).toBe(false);
  });

  it("looks at primary data of a raw document", () => {
    expect(rawDocIsRestricted({ data: { id: "1", attributes: { restricted: true } } })).toBe(true);
    expect(rawDocIsRestricted({ data: [{ id: "1", attributes: { restricted: true } }] })).toBe(true);
    expect(rawDocIsRestricted({ data: { id: "1", attributes: { name: "ok" } } })).toBe(false);
    expect(rawDocIsRestricted({ id: "1", restricted: true })).toBe(true);
  });
});

describe("filterRestrictedPayload", () => {
  it("drops flattened camelCase items and counts them, leaving meta alone", () => {
    const meta = { currentPage: 1, totalCount: 3 };
    const f = filterRestrictedPayload({
      data: [
        { id: "1", name: "Alpha", restricted: false },
        { id: "2", name: "Beta", restricted: true },
        { id: "3", name: "Gamma" },
      ],
      meta,
    });
    const v = f.value as { data: Array<{ id: string }>; meta: unknown; _hidden_restricted: number };
    expect(v.data.map((d) => d.id)).toEqual(["1", "3"]);
    expect(v._hidden_restricted).toBe(1);
    expect(v.meta).toEqual(meta);
    expect(f.refuse).toBe(false);
  });

  it("drops raw JSON:API items", () => {
    const f = filterRestrictedPayload({
      data: [
        { id: "1", type: "documents", attributes: { name: "Alpha", restricted: true } },
        { id: "2", type: "documents", attributes: { name: "Beta", restricted: false } },
      ],
    });
    const v = f.value as { data: Array<{ id: string }>; _hidden_restricted: number };
    expect(v.data.map((d) => d.id)).toEqual(["2"]);
    expect(v._hidden_restricted).toBe(1);
  });

  it("filters included[] and adds it to the count", () => {
    const f = filterRestrictedPayload({
      data: [{ id: "1", attributes: { name: "A", restricted: true } }],
      included: [
        { id: "9", type: "passwords", attributes: { name: "secret-thing", restricted: true } },
        { id: "10", type: "passwords", attributes: { name: "fine" } },
      ],
    });
    const v = f.value as { data: unknown[]; included: Array<{ id: string }>; _hidden_restricted: number };
    expect(v.data).toEqual([]);
    expect(v.included.map((i) => i.id)).toEqual(["10"]);
    expect(v._hidden_restricted).toBe(2);
  });

  it("adds no note and returns the payload untouched when nothing is restricted", () => {
    const payload = { data: [{ id: "1", restricted: false }, { id: "2" }], meta: { totalCount: 2 } };
    const f = filterRestrictedPayload(payload);
    expect(f.value).toBe(payload);
    expect(f.hidden).toBe(0);
    expect(JSON.stringify(f.value)).not.toContain("_hidden_restricted");
  });

  it("does not treat a string 'true' or a missing flag as restricted", () => {
    const f = filterRestrictedPayload({ data: [{ id: "1", restricted: "true" }, { id: "2" }] });
    expect((f.value as { data: unknown[] }).data).toHaveLength(2);
  });

  it("refuses a restricted single record, flattened or raw", () => {
    expect(filterRestrictedPayload({ id: "1", name: "Alpha", restricted: true }).refuse).toBe(true);
    expect(filterRestrictedPayload({ data: { id: "1", attributes: { restricted: true } } }).refuse).toBe(true);
    expect(filterRestrictedPayload({ id: "1", name: "Alpha" }).refuse).toBe(false);
  });
});

describe("applyRestrictedFilter", () => {
  it("rewrites a list result, keeping a leading note", () => {
    const body = JSON.stringify({ data: [{ id: "1", name: "Alpha" }, { id: "2", name: "Beta", restricted: true }] }, null, 2);
    const out = applyRestrictedFilter(textResult(`NOTE: something\n\n${body}`));
    const t = textOf(out);
    expect(t.startsWith("NOTE: something\n\n")).toBe(true);
    expect(t).toContain("Alpha");
    expect(t).not.toContain("Beta");
    expect(t).toContain('"_hidden_restricted": 1');
  });

  it("refuses a restricted single record and leaks none of its fields", () => {
    const out = applyRestrictedFilter(textResult(JSON.stringify({ id: "5", name: "Hidden Thing", notes: "tiny secret", restricted: true })));
    expect(isErr(out)).toBe(true);
    expect(textOf(out)).toContain("restricted in IT Glue");
    expect(textOf(out)).not.toContain("Hidden Thing");
    expect(textOf(out)).not.toContain("tiny secret");
  });

  it("leaves results without restricted items byte-identical", () => {
    const r = textResult(JSON.stringify({ data: [{ id: "1" }] }, null, 2));
    expect(applyRestrictedFilter(r)).toEqual(r);
  });

  it("passes error results through", () => {
    const r = textResult('Error: {"restricted": true}', true);
    expect(applyRestrictedFilter(r)).toBe(r);
  });

  it("fails closed on unparseable text that still shows a restricted flag", () => {
    const out = applyRestrictedFilter(textResult('truncated {"id": "1", "restricted": true, "name": "Hidden'));
    expect(isErr(out)).toBe(true);
    expect(textOf(out)).not.toContain("Hidden");
  });
});

describe("parentRestrictionRefusal", () => {
  it("refuses a restricted parent", async () => {
    const r = await parentRestrictionRefusal({ getRaw: async () => ({ data: { id: "1", attributes: { restricted: true } } }) }, "/documents/1");
    expect(r && isErr(r)).toBe(true);
  });
  it("allows an unrestricted parent, with the flag missing or false", async () => {
    expect(await parentRestrictionRefusal({ getRaw: async () => ({ data: { id: "1", attributes: {} } }) }, "/documents/1")).toBeNull();
    expect(await parentRestrictionRefusal({ getRaw: async () => ({ data: { id: "1", attributes: { restricted: false } } }) }, "/documents/1")).toBeNull();
  });
  it("fails closed when the lookup errors", async () => {
    const r = await parentRestrictionRefusal({ getRaw: async () => { throw new Error("boom"); } }, "/documents/1");
    expect(r && isErr(r)).toBe(true);
    expect(textOf(r)).toContain("could not be checked");
  });
});

// ------------------------------------------------------ through the server ---

interface Call { method: string; url: string }
type Handler = (method: string, url: string) => unknown | undefined;

function resp(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

function install(handler: Handler): Call[] {
  const calls: Call[] = [];
  mockFetch.mockImplementation((url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const u = decodeURIComponent(String(url));
    calls.push({ method, url: u });
    const body = handler(method, u);
    if (body === undefined) return resp({ errors: [{ detail: `no route ${method} ${u}` }] }, 500);
    return resp(body);
  });
  return calls;
}

async function connect(): Promise<Client> {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "restricted-test", version: "1.0.0" });
  await client.connect(c);
  return client;
}

const one = (id: string, type: string, attributes: Record<string, unknown>) => ({ data: { id, type, attributes } });
const many = (items: Array<{ id: string; type: string; attributes: Record<string, unknown> }>) => ({
  data: items,
  meta: { "current-page": 1, "total-count": items.length },
});
const writesOf = (calls: Call[]) => calls.filter((c) => c.method !== "GET");
const T0 = "2026-01-01T00:00:00.000Z";

beforeEach(() => mockFetch.mockReset());

describe("lists and searches through the server", () => {
  it("search_documents hides restricted documents and reports the count", async () => {
    install((m, u) =>
      /\/organizations\/1\/relationships\/documents/.test(u)
        ? many([
            { id: "10", type: "documents", attributes: { name: "Open Runbook" } },
            { id: "11", type: "documents", attributes: { name: "Locked Runbook", restricted: true } },
          ])
        : undefined
    );
    const c = await connect();
    const r = await c.callTool({ name: "search_documents", arguments: { organization_id: 1 } });
    const t = textOf(r);
    expect(isErr(r)).toBe(false);
    expect(t).toContain("Open Runbook");
    expect(t).not.toContain("Locked Runbook");
    expect(t).toContain('"_hidden_restricted": 1');
    expect(t).toContain("<itglue-data>");
  });

  it("search_passwords hides restricted passwords", async () => {
    install((m, u) =>
      /\/passwords/.test(u)
        ? many([
            { id: "1", type: "passwords", attributes: { name: "Open Login" } },
            { id: "2", type: "passwords", attributes: { name: "Locked Login", restricted: true } },
          ])
        : undefined
    );
    const c = await connect();
    const t = textOf(await c.callTool({ name: "search_passwords", arguments: { organization_id: 1 } }));
    expect(t).toContain("Open Login");
    expect(t).not.toContain("Locked Login");
    expect(t).toContain('"_hidden_restricted": 1');
  });

  it("list_document_folders hides restricted folders", async () => {
    install((m, u) =>
      /document_folders/.test(u)
        ? many([
            { id: "1", type: "document-folders", attributes: { name: "Public Folder" } },
            { id: "2", type: "document-folders", attributes: { name: "Locked Folder", restricted: true } },
          ])
        : undefined
    );
    const c = await connect();
    const t = textOf(await c.callTool({ name: "list_document_folders", arguments: { organization_id: 1 } }));
    expect(t).toContain("Public Folder");
    expect(t).not.toContain("Locked Folder");
  });

  it("search_flexible_assets and search_configurations hide restricted items", async () => {
    install((m, u) =>
      /\/flexible_assets/.test(u)
        ? many([
            { id: "1", type: "flexible-assets", attributes: { name: "Open Asset" } },
            { id: "2", type: "flexible-assets", attributes: { name: "Locked Asset", restricted: true } },
          ])
        : /\/configurations/.test(u)
          ? many([
              { id: "3", type: "configurations", attributes: { name: "Open Box" } },
              { id: "4", type: "configurations", attributes: { name: "Locked Box", restricted: true } },
            ])
          : undefined
    );
    const c = await connect();
    const fa = textOf(await c.callTool({ name: "search_flexible_assets", arguments: { flexible_asset_type_id: 1, organization_id: 1 } }));
    expect(fa).toContain("Open Asset");
    expect(fa).not.toContain("Locked Asset");
    const cfg = textOf(await c.callTool({ name: "search_configurations", arguments: { organization_id: 1 } }));
    expect(cfg).toContain("Open Box");
    expect(cfg).not.toContain("Locked Box");
  });
});

describe("single-record reads through the server", () => {
  it("get_document refuses a restricted document and returns none of its fields", async () => {
    const calls = install((m, u) =>
      /\/documents\/5$/.test(u) ? one("5", "documents", { name: "Locked Doc", restricted: true }) : undefined
    );
    const c = await connect();
    const r = await c.callTool({ name: "get_document", arguments: { organization_id: 1, id: 5 } });
    expect(isErr(r)).toBe(true);
    expect(textOf(r)).toContain("restricted in IT Glue");
    expect(textOf(r)).not.toContain("Locked Doc");
    // No card / section reads were made on behalf of the restricted document.
    expect(calls.every((x) => !/sections/.test(x.url))).toBe(true);
  });

  it.each([
    ["get_password", { id: 6 }, /\/passwords\/6/, "passwords"],
    ["get_configuration", { id: 7 }, /\/configurations\/7/, "configurations"],
    ["get_location", { id: 8 }, /\/locations\/8/, "locations"],
    ["get_organization", { id: 9 }, /\/organizations\/9/, "organizations"],
  ])("%s refuses a restricted record", async (tool, args, re, type) => {
    install((m, u) => (re.test(u) ? one("1", type, { name: "Locked Thing", restricted: true }) : undefined));
    const c = await connect();
    const r = await c.callTool({ name: tool, arguments: args });
    expect(isErr(r)).toBe(true);
    expect(textOf(r)).toContain("restricted in IT Glue");
    expect(textOf(r)).not.toContain("Locked Thing");
  });

  it("get_password still returns an unrestricted record", async () => {
    install((m, u) => (/\/passwords\/6/.test(u) ? one("6", "passwords", { name: "Open Login" }) : undefined));
    const c = await connect();
    const r = await c.callTool({ name: "get_password", arguments: { id: 6 } });
    expect(isErr(r)).toBe(false);
    expect(textOf(r)).toContain("Open Login");
  });
});

describe("child data keyed by a parent id", () => {
  it("list_document_sections refuses a restricted parent without fetching sections", async () => {
    const calls = install((m, u) =>
      /\/documents\/5$/.test(u) ? one("5", "documents", { name: "Locked Doc", restricted: true }) : undefined
    );
    const c = await connect();
    const r = await c.callTool({ name: "list_document_sections", arguments: { document_id: 5 } });
    expect(isErr(r)).toBe(true);
    expect(textOf(r)).toContain("restricted");
    expect(calls.some((x) => /relationships\/sections/.test(x.url))).toBe(false);
  });

  it("list_document_sections refuses when the parent lookup errors", async () => {
    const calls = install(() => undefined);
    const c = await connect();
    const r = await c.callTool({ name: "list_document_sections", arguments: { document_id: 5 } });
    expect(isErr(r)).toBe(true);
    expect(textOf(r)).toContain("restrictions");
    expect(calls.some((x) => /relationships\/sections/.test(x.url))).toBe(false);
  });

  it("list_document_sections works for an unrestricted parent", async () => {
    install((m, u) =>
      /\/documents\/5$/.test(u)
        ? one("5", "documents", { name: "Open Doc" })
        : /documents\/5\/relationships\/sections/.test(u)
          ? many([{ id: "1", type: "document-sections", attributes: { content: "<p>hello</p>" } }])
          : undefined
    );
    const c = await connect();
    const r = await c.callTool({ name: "list_document_sections", arguments: { document_id: 5 } });
    expect(isErr(r)).toBe(false);
    expect(textOf(r)).toContain("hello");
  });

  it("list_attachments refuses a restricted parent without fetching attachments", async () => {
    const calls = install((m, u) =>
      /\/configurations\/3$/.test(u) ? one("3", "configurations", { name: "Locked Box", restricted: true }) : undefined
    );
    const c = await connect();
    const r = await c.callTool({ name: "list_attachments", arguments: { resource_type: "configurations", resource_id: 3 } });
    expect(isErr(r)).toBe(true);
    expect(textOf(r)).toContain("restricted");
    expect(calls.some((x) => /relationships\/attachments/.test(x.url))).toBe(false);
  });
});

describe("writes on restricted records are refused before anything is sent", () => {
  const lockedDoc = (m: string, u: string) =>
    /\/documents\/7$/.test(u) ? one("7", "documents", { name: "Locked Doc", restricted: true, "updated-at": T0 }) : undefined;

  it.each([
    ["create_document_section", { document_id: 7, section_type: "text", content: "<p>x</p>" }],
    ["update_document_section", { document_id: 7, section_id: 9, content: "<p>x</p>" }],
    ["delete_document_section", { document_id: 7, section_id: 9 }],
    ["create_attachment", { resource_type: "documents", resource_id: 7, file_name: "a.txt", content: "aGVsbG8=" }],
    ["publish_document", { document_id: 7 }],
    ["archive_document", { document_id: 7 }],
  ])("%s on a restricted document", async (tool, args) => {
    const calls = install(lockedDoc);
    const c = await connect();
    for (const extra of [{}, { confirm: true, expected_updated_at: T0, preview_token: "x" }]) {
      const r = await c.callTool({ name: tool, arguments: { ...args, ...extra } });
      expect(isErr(r)).toBe(true);
      expect(textOf(r)).toContain("restricted");
    }
    expect(writesOf(calls)).toEqual([]);
    // Section bodies were never read on behalf of a restricted parent.
    expect(calls.some((x) => /relationships\/sections/.test(x.url))).toBe(false);
  });

  it("a section write is refused when the parent lookup errors", async () => {
    const calls = install(() => undefined);
    const c = await connect();
    const r = await c.callTool({ name: "update_document_section", arguments: { document_id: 7, section_id: 9, content: "<p>x</p>" } });
    expect(isErr(r)).toBe(true);
    expect(writesOf(calls)).toEqual([]);
  });

  it("archive_configuration refuses a restricted configuration", async () => {
    const calls = install((m, u) =>
      /\/configurations\/3/.test(u) ? one("3", "configurations", { name: "Locked Box", restricted: true, "updated-at": T0 }) : undefined
    );
    const c = await connect();
    const r = await c.callTool({ name: "archive_configuration", arguments: { configuration_id: 3 } });
    expect(isErr(r)).toBe(true);
    expect(textOf(r)).toContain("restricted in IT Glue");
    expect(textOf(r)).not.toContain("Locked Box");
    expect(writesOf(calls)).toEqual([]);
  });

  it("update_location refuses a restricted location", async () => {
    const calls = install((m, u) =>
      /\/locations\/4/.test(u) ? one("4", "locations", { name: "Locked Site", restricted: true, "updated-at": T0 }) : undefined
    );
    const c = await connect();
    const r = await c.callTool({ name: "update_location", arguments: { organization_id: 1, id: 4, city: "Nowhere" } });
    expect(isErr(r)).toBe(true);
    expect(textOf(r)).toContain("restricted");
    expect(writesOf(calls)).toEqual([]);
  });

  it("update_flexible_asset refuses a restricted asset before the type gate or any write", async () => {
    const calls = install((m, u) =>
      /\/flexible_assets\/12/.test(u)
        ? one("12", "flexible-assets", { name: "Locked Asset", restricted: true, "flexible-asset-type-id": 3, traits: { a: "b" }, "updated-at": T0 })
        : undefined
    );
    const c = await connect();
    const r = await c.callTool({ name: "update_flexible_asset", arguments: { id: 12, traits: { a: "c" } } });
    expect(isErr(r)).toBe(true);
    expect(textOf(r)).toContain("restricted");
    expect(textOf(r)).not.toContain("Locked Asset");
    expect(writesOf(calls)).toEqual([]);
  });

  it("an unrestricted parent still allows a section preview", async () => {
    install((m, u) =>
      /\/documents\/7$/.test(u)
        ? one("7", "documents", { name: "Open Doc", restricted: false, "updated-at": T0 })
        : /relationships\/sections\/9$/.test(u)
          ? one("9", "document-sections", { content: "<p>old</p>", "resource-type": "Document::Text", "updated-at": T0 })
          : undefined
    );
    const c = await connect();
    const r = await c.callTool({ name: "update_document_section", arguments: { document_id: 7, section_id: 9, content: "<p>new</p>" } });
    expect(isErr(r)).toBe(false);
    expect(textOf(r)).toContain("Nothing was written");
  });
});

describe("id arguments must be positive integers (ITG-019)", () => {
  const bad = ["5/relationships/sections?", "5/relationships/sections#", "5?x=1", "5#x", "../5", "5.0", "-5", "0", " 5", "5 "];

  it.each(bad)("list_document_sections refuses document_id %j before any request", async (id) => {
    const calls = install(() => many([]));
    const c = await connect();
    const r = await c.callTool({ name: "list_document_sections", arguments: { document_id: id } });
    expect(isErr(r)).toBe(true);
    expect(textOf(r)).toContain("positive integer");
    expect(calls.length).toBe(0);
  });

  it.each(bad)("list_attachments refuses resource_id %j before any request", async (id) => {
    const calls = install(() => many([]));
    const c = await connect();
    const r = await c.callTool({ name: "list_attachments", arguments: { resource_type: "documents", resource_id: id } });
    expect(isErr(r)).toBe(true);
    expect(calls.length).toBe(0);
  });

  it.each([
    ["get_document", { organization_id: 1, id: "5/relationships/sections?" }],
    ["get_password", { id: "6?x" }],
    ["get_configuration", { id: "7#x" }],
    ["get_organization", { id: "9/relationships/documents" }],
    ["search_documents", { organization_id: "1/relationships/documents?" }],
  ])("%s refuses a non-integer id before any request", async (tool, args) => {
    const calls = install(() => many([]));
    const c = await connect();
    const r = await c.callTool({ name: tool, arguments: args });
    expect(isErr(r)).toBe(true);
    expect(textOf(r)).toContain("positive integer");
    expect(calls.length).toBe(0);
  });

  it("accepts a digit-string id", async () => {
    install((m, u) => (/\/passwords\/6/.test(u) ? one("6", "passwords", { name: "Open Login" }) : undefined));
    const c = await connect();
    const r = await c.callTool({ name: "get_password", arguments: { id: "6" } });
    expect(isErr(r)).toBe(false);
  });

  it("leaves psa_id and rmm_id (query filters) alone", async () => {
    install(() => many([]));
    const c = await connect();
    const r = await c.callTool({ name: "search_configurations", arguments: { organization_id: 1, psa_id: "abc-123", rmm_id: "x/y" } });
    expect(textOf(r)).not.toContain("positive integer");
  });
});
