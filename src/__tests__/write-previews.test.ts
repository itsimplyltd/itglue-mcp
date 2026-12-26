/**
 * Preview-by-default contract for the write tools (all values are obviously fake).
 *
 * Existing-record actions: default call previews and writes nothing; confirm
 * without expected_updated_at is refused; a stale expected_updated_at is refused;
 * a correct confirm writes, re-reads and verifies.
 * Creates: same, but guarded by a preview_token.
 * Every result carries a normalised `_card`, and the card's confirmArgs are the
 * exact arguments that confirm the write.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../mcp-server.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CARD_TOOLS, CHANGE_CARD_RESOURCE_URI, type ChangeCard } from "../write-card.js";
import { sectionStamp } from "../guarded-writes.js";
import { unwrapUntrusted } from "./unwrap.js";

const T0 = "2026-01-01T00:00:00.000Z";

async function connect(): Promise<Client> {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "write-previews-test", version: "1.0.0" });
  await client.connect(c);
  return client;
}

type Reply = { status?: number; body?: unknown };
interface Route {
  method: string;
  re: RegExp;
  reply: (n: number) => Reply;
}
interface Call {
  method: string;
  url: string;
  body?: Record<string, unknown>;
}

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

function install(routes: Route[]): Call[] {
  const counts = new Map<Route, number>();
  const calls: Call[] = [];
  mockFetch.mockImplementation((url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const u = decodeURIComponent(String(url));
    calls.push({ method, url: u, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined });
    const r = routes.find((x) => x.method === method && x.re.test(u));
    // Parent-restriction lookup (GET /documents/<id>) for section writes: an unrestricted parent unless a test routes it.
    if (!r && method === "GET" && /\/documents\/\d+$/.test(u)) {
      return jsonResponse({ data: { id: "7", type: "documents", attributes: { name: "Parent" } } });
    }
    if (!r) return jsonResponse({ errors: [{ detail: `no route ${method} ${u}` }] }, 500);
    const n = counts.get(r) ?? 0;
    counts.set(r, n + 1);
    const out = r.reply(n);
    return jsonResponse(out.body ?? null, out.status ?? 200);
  });
  return calls;
}

const doc = (id: string, type: string, attributes: Record<string, unknown>, relationships?: Record<string, unknown>) => ({
  data: { id, type, attributes, ...(relationships ? { relationships } : {}) },
});
const list = (items: Array<{ id: string; type: string; attributes: Record<string, unknown> }>) => ({ data: items });
const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");

function text(r: unknown): string {
  return unwrapUntrusted((r as { content: Array<{ text: string }> }).content[0].text);
}
function isErr(r: unknown): boolean {
  return (r as { isError?: boolean }).isError === true;
}
function parse(r: unknown): Record<string, unknown> & { _card: ChangeCard } {
  const t = text(r);
  const cut = t.startsWith("{") ? 0 : t.lastIndexOf("\n{") + 1;
  return JSON.parse(t.slice(cut));
}

beforeEach(() => {
  mockFetch.mockReset();
});

// ------------------------------------------------------- existing records ---

interface ExistingCase {
  tool: string;
  args: Record<string, unknown>;
  action: ChangeCard["action"];
  entityType: string;
  readRe: RegExp;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  readType: string;
  readId: string;
  write: { method: string; re: RegExp; body?: Record<string, unknown> };
  deletes?: boolean;
  extraRoutes?: Route[];
}

const CONFIG_REL = { "adapters-resources": { data: [] } };

const EXISTING: ExistingCase[] = [
  {
    tool: "update_location",
    args: { organization_id: 1, id: 5, phone: "555-0199" },
    action: "update", entityType: "location", readRe: /\/locations\/5$/, readType: "locations", readId: "5",
    before: { name: "Test Site", phone: "555-0100", "updated-at": T0 },
    after: { name: "Test Site", phone: "555-0199", "updated-at": "2026-01-02T00:00:00.000Z" },
    write: { method: "PATCH", re: /\/organizations\/1\/relationships\/locations\/5$/, body: { data: { type: "locations", attributes: { phone: "555-0199" } } } },
  },
  {
    tool: "update_document_section",
    args: { document_id: 7, section_id: 9, content: "<p>new</p>" },
    action: "update", entityType: "document section", readRe: /\/documents\/7\/relationships\/sections\/9$/, readType: "document-sections", readId: "9",
    before: { content: "<p>old</p>", "resource-type": "Document::Text", "updated-at": T0 },
    after: { content: "<p>new</p>", "resource-type": "Document::Text", "updated-at": "2026-01-02T00:00:00.000Z" },
    write: { method: "PATCH", re: /\/documents\/7\/relationships\/sections\/9$/, body: { data: { type: "document-sections", attributes: { content: "<p>new</p>" } } } },
  },
  {
    tool: "delete_document_section",
    args: { document_id: 7, section_id: 9 },
    action: "delete", entityType: "document section", readRe: /\/documents\/7\/relationships\/sections\/9$/, readType: "document-sections", readId: "9",
    before: { content: "<p>old</p>", "resource-type": "Document::Text", "updated-at": T0 },
    after: {},
    write: { method: "DELETE", re: /\/documents\/7\/relationships\/sections\/9$/ },
    deletes: true,
  },
  {
    tool: "publish_document",
    args: { document_id: 7 },
    action: "publish", entityType: "document", readRe: /\/documents\/7$/, readType: "documents", readId: "7",
    before: { name: "Test Doc", published: false, "updated-at": T0 },
    after: { name: "Test Doc", published: true, "updated-at": "2026-01-02T00:00:00.000Z" },
    write: { method: "PATCH", re: /\/documents\/7\/publish$/ },
  },
  {
    tool: "archive_document",
    args: { document_id: 7 },
    action: "archive", entityType: "document", readRe: /\/documents\/7$/, readType: "documents", readId: "7",
    before: { name: "Test Doc", archived: false, "updated-at": T0 },
    after: { name: "Test Doc", archived: true, "updated-at": "2026-01-02T00:00:00.000Z" },
    write: { method: "PATCH", re: /\/documents\/7$/, body: { data: { type: "documents", attributes: { archived: true } } } },
  },
  {
    tool: "unarchive_document",
    args: { document_id: 7 },
    action: "unarchive", entityType: "document", readRe: /\/documents\/7$/, readType: "documents", readId: "7",
    before: { name: "Test Doc", archived: true, "updated-at": T0 },
    after: { name: "Test Doc", archived: false, "updated-at": "2026-01-02T00:00:00.000Z" },
    write: { method: "PATCH", re: /\/documents\/7$/, body: { data: { type: "documents", attributes: { archived: false } } } },
  },
  {
    tool: "archive_configuration",
    args: { configuration_id: 3 },
    action: "archive", entityType: "configuration", readRe: /\/configurations\/3(\?|$)/, readType: "configurations", readId: "3",
    before: { name: "test-host-01", archived: false, "updated-at": T0 },
    after: { name: "test-host-01", archived: true, "updated-at": "2026-01-02T00:00:00.000Z" },
    write: { method: "PATCH", re: /\/configurations\/3$/, body: { data: { type: "configurations", attributes: { archived: true } } } },
  },
  {
    tool: "unarchive_configuration",
    args: { configuration_id: 3 },
    action: "unarchive", entityType: "configuration", readRe: /\/configurations\/3(\?|$)/, readType: "configurations", readId: "3",
    before: { name: "test-host-01", archived: true, "updated-at": T0 },
    after: { name: "test-host-01", archived: false, "updated-at": "2026-01-02T00:00:00.000Z" },
    write: { method: "PATCH", re: /\/configurations\/3$/, body: { data: { type: "configurations", attributes: { archived: false } } } },
  },
];

// Document sections are guarded by a content-hash version stamp, not IT Glue's
// updated-at (which IT Glue does not move when a section is edited).
function stampFor(c: ExistingCase): string {
  return c.readType === "document-sections"
    ? (sectionStamp({ id: c.readId, type: c.readType, attributes: c.before }) as string)
    : T0;
}

function existingRoutes(c: ExistingCase): { routes: Route[]; wrote: () => boolean } {
  let written = false;
  const rel = c.readType === "configurations" ? CONFIG_REL : undefined;
  const routes: Route[] = [
    {
      method: "GET",
      re: c.readRe,
      reply: () =>
        c.deletes && written
          ? { status: 404, body: { errors: [{ detail: "not found" }] } }
          : { body: doc(c.readId, c.readType, written ? c.after : c.before, rel) },
    },
    {
      method: c.write.method,
      re: c.write.re,
      reply: () => {
        written = true;
        return c.deletes ? { status: 204, body: null } : { body: doc(c.readId, c.readType, c.after) };
      },
    },
  ];
  return { routes, wrote: () => written };
}

describe.each(EXISTING)("$tool (existing record, preview by default)", (c) => {
  it("preview writes nothing and returns updated_at plus a card", async () => {
    const calls = install(existingRoutes(c).routes);
    const client = await connect();
    const out = parse(await client.callTool({ name: c.tool, arguments: c.args }));
    expect(writes(calls)).toEqual([]);
    expect(out["preview"]).toBe(true);
    expect(out["written"]).toBe(false);
    expect(out["updated_at"]).toBe(stampFor(c));
    const card = out._card;
    expect(card.action).toBe(c.action);
    expect(card.entityType).toBe(c.entityType);
    expect(card.tool).toBe(c.tool);
    expect(Array.isArray(card.changes)).toBe(true);
    expect(Array.isArray(card.warnings)).toBe(true);
    expect(card.confirmArgs).toEqual({ ...c.args, confirm: true, expected_updated_at: stampFor(c) });
    expect("recordName" in card && "recordUrl" in card).toBe(true);
  });

  it("confirm without expected_updated_at is refused and writes nothing", async () => {
    const calls = install(existingRoutes(c).routes);
    const client = await connect();
    const r = await client.callTool({ name: c.tool, arguments: { ...c.args, confirm: true } });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("expected_updated_at");
    expect(writes(calls)).toEqual([]);
  });

  it("a stale expected_updated_at is refused and writes nothing", async () => {
    const calls = install(existingRoutes(c).routes);
    const client = await connect();
    const r = await client.callTool({
      name: c.tool,
      arguments: { ...c.args, confirm: true, expected_updated_at: "2025-12-31T00:00:00.000Z" },
    });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("Nothing was written");
    expect(writes(calls)).toEqual([]);
  });

  it("confirm with the card's confirmArgs writes, re-reads and verifies", async () => {
    const { routes } = existingRoutes(c);
    const calls = install(routes);
    const client = await connect();
    const preview = parse(await client.callTool({ name: c.tool, arguments: c.args }));
    const r = await client.callTool({ name: c.tool, arguments: preview._card.confirmArgs as Record<string, unknown> });
    expect(isErr(r)).toBe(false);
    const w = writes(calls);
    expect(w).toHaveLength(1);
    expect(w[0].method).toBe(c.write.method);
    expect(w[0].url).toMatch(c.write.re);
    if (c.write.body) expect(w[0].body).toEqual(c.write.body);
    const out = parse(r);
    expect(out["written"]).toBe(true);
    expect((out["verification"] as { verified: boolean }).verified).toBe(true);
    expect(out._card.result?.verified).toBe(true);
    expect(out._card.confirmArgs).toBeNull();
    expect(out._card.tool).toBe(c.tool);
    // a re-read after the write happened
    const lastWrite = calls.findIndex((x) => x.method !== "GET");
    expect(calls.slice(lastWrite + 1).some((x) => x.method === "GET") || c.deletes === true).toBe(true);
  });
});

describe("a refused write (422) on an existing record", () => {
  async function refused(c: ExistingCase, after: Record<string, unknown>, args = c.args) {
    let sent = false;
    const rel = c.readType === "configurations" ? CONFIG_REL : undefined;
    install([
      { method: "GET", re: c.readRe, reply: () => ({ body: doc(c.readId, c.readType, sent ? after : c.before, rel) }) },
      { method: c.write.method, re: c.write.re, reply: () => { sent = true; return { status: 422, body: { errors: [{ title: "Unprocessable" }] } }; } },
    ]);
    const r = await (await connect()).callTool({ name: c.tool, arguments: { ...args, confirm: true, expected_updated_at: stampFor(c) } });
    expect(sent).toBe(true);
    expect(isErr(r)).toBe(true);
    return text(r);
  }
  it.each(EXISTING.filter((c) => !c.deletes))("$tool: says possibly applied when the change is there", async (c) => {
    const t = await refused(c, c.after);
    expect(t).toMatch(/POSSIBLY (PARTLY )?APPLIED/);
    expect(t).not.toContain("someone else");
  });
  it.each(EXISTING)("$tool: says unchanged when nothing differs", async (c) => {
    expect(await refused(c, c.before)).toContain("is unchanged, so nothing was written");
  });
  it("recognises a section longer than the 400 characters a preview shows", async () => {
    const c = EXISTING[1];
    const content = `<p>${"x".repeat(900)}</p>`;
    const t = await refused(c, { ...c.after, content }, { ...c.args, content });
    expect(t).toContain("POSSIBLY APPLIED");
    expect(t).not.toContain("someone else");
  });
  it("does not claim an archive was applied when only something else changed", async () => {
    const c = EXISTING[4];
    const t = await refused(c, { ...c.before, name: "Renamed" });
    expect(t).not.toContain("APPLIED");
    expect(t).toContain("possibly by someone else: name");
  });
  it("says unknown when re-publishing a document that was already published", async () => {
    const c = { ...EXISTING[3], before: { ...EXISTING[3].before, published: true } };
    expect(await refused(c, c.before)).toContain("outcome is unknown");
  });
});

describe("existing-record verification failure", () => {
  it("reports WRITE APPLIED BUT VERIFICATION FAILED when the re-read disagrees", async () => {
    const c = EXISTING[3]; // publish_document
    let written = false;
    install([
      { method: "GET", re: c.readRe, reply: () => ({ body: doc("7", "documents", { name: "Test Doc", published: false, "updated-at": T0 }) }) },
      { method: "PATCH", re: c.write.re, reply: () => { written = true; return { body: doc("7", "documents", {}) }; } },
    ]);
    const client = await connect();
    const r = await client.callTool({ name: "publish_document", arguments: { document_id: 7, confirm: true, expected_updated_at: T0 } });
    expect(written).toBe(true);
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("VERIFICATION FAILED");
    expect(parse(r)._card.result?.verified).toBe(false);
  });

  it("surfaces an IT Glue rejection of the write without claiming success", async () => {
    const c = EXISTING[0];
    install([
      { method: "GET", re: c.readRe, reply: () => ({ body: doc("5", "locations", c.before) }) },
      { method: "PATCH", re: c.write.re, reply: () => ({ status: 422, body: { errors: [{ detail: "bad" }] } }) },
    ]);
    const client = await connect();
    const r = await client.callTool({ name: "update_location", arguments: { ...c.args, confirm: true, expected_updated_at: T0 } });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("422");
  });
});

// ---------------------------------------------------------------- creates ---

interface CreateCase {
  tool: string;
  args: Record<string, unknown>;
  entityType: string;
  routes: (state: { created: boolean }) => Route[];
  write: { url: RegExp; body: Record<string, unknown> };
}

const CREATES: CreateCase[] = [
  {
    tool: "create_location",
    args: { organization_id: 1, name: "Test Site", phone: "555-0100" },
    entityType: "location",
    write: { url: /\/organizations\/1\/relationships\/locations$/, body: { data: { type: "locations", attributes: { name: "Test Site", phone: "555-0100" } } } },
    routes: (st) => [
      { method: "GET", re: /\/locations\?/, reply: () => ({ body: list([]) }) },
      { method: "POST", re: /\/organizations\/1\/relationships\/locations$/, reply: () => { st.created = true; return { body: doc("11", "locations", { name: "Test Site" }) }; } },
      { method: "GET", re: /\/locations\/11$/, reply: () => ({ body: doc("11", "locations", { name: "Test Site", phone: "555-0100" }) }) },
    ],
  },
  {
    tool: "create_document",
    args: { organization_id: 1, name: "Test Doc", skip_folder_prompt: true },
    entityType: "document",
    write: { url: /\/organizations\/1\/relationships\/documents$/, body: { data: { type: "documents", attributes: { name: "Test Doc" } } } },
    routes: (st) => [
      { method: "GET", re: /\/organizations\/1\/relationships\/documents\?/, reply: () => ({ body: list([]) }) },
      { method: "POST", re: /\/organizations\/1\/relationships\/documents$/, reply: () => { st.created = true; return { body: doc("21", "documents", { name: "Test Doc" }) }; } },
      { method: "GET", re: /\/documents\/21$/, reply: () => ({ body: doc("21", "documents", { name: "Test Doc" }) }) },
    ],
  },
  {
    tool: "create_document_section",
    args: { document_id: 7, section_type: "text", content: "<p>x</p>" },
    entityType: "document section",
    write: { url: /\/documents\/7\/relationships\/sections$/, body: { data: { type: "document-sections", attributes: { resource_type: "Document::Text", content: "<p>x</p>" } } } },
    routes: (st) => [
      { method: "GET", re: /\/documents\/7$/, reply: () => ({ body: doc("7", "documents", { name: "Test Doc" }) }) },
      { method: "POST", re: /\/documents\/7\/relationships\/sections$/, reply: () => { st.created = true; return { body: doc("31", "document-sections", { content: "<p>x</p>" }) }; } },
      { method: "GET", re: /\/documents\/7\/relationships\/sections$/, reply: () => ({ body: list([{ id: "31", type: "document-sections", attributes: { content: "<p>x</p>" } }]) }) },
    ],
  },
  {
    tool: "create_attachment",
    args: { resource_type: "configurations", resource_id: 3, file_name: "a.txt", content: "aGVsbG8=" },
    entityType: "attachment",
    write: { url: /\/configurations\/3\/relationships\/attachments$/, body: { data: { type: "attachments", attributes: { attachment: { content: "aGVsbG8=", file_name: "a.txt" } } } } },
    routes: (st) => [
      { method: "GET", re: /\/configurations\/3$/, reply: () => ({ body: doc("3", "configurations", { name: "test-host-01" }) }) },
      { method: "POST", re: /\/configurations\/3\/relationships\/attachments$/, reply: () => { st.created = true; return { body: doc("41", "attachments", { "file-name": "a.txt" }) }; } },
      { method: "GET", re: /\/configurations\/3\/relationships\/attachments$/, reply: () => ({ body: list([{ id: "41", type: "attachments", attributes: {} }]) }) },
    ],
  },
];

describe.each(CREATES)("$tool (create, preview by default)", (c) => {
  it("preview writes nothing and returns a preview_token and a card", async () => {
    const calls = install(c.routes({ created: false }));
    const client = await connect();
    const out = parse(await client.callTool({ name: c.tool, arguments: c.args }));
    expect(writes(calls)).toEqual([]);
    expect(out["preview"]).toBe(true);
    expect(out["written"]).toBe(false);
    expect(typeof out["preview_token"]).toBe("string");
    expect(out._card.action).toBe("create");
    expect(out._card.entityType).toBe(c.entityType);
    expect(out._card.tool).toBe(c.tool);
    expect(out._card.changes.length).toBeGreaterThan(0);
    expect(out._card.confirmArgs).toEqual({ ...c.args, confirm: true, preview_token: out["preview_token"] });
  });

  it("confirm without a preview_token is refused", async () => {
    const calls = install(c.routes({ created: false }));
    const client = await connect();
    const r = await client.callTool({ name: c.tool, arguments: { ...c.args, confirm: true } });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("preview_token");
    expect(writes(calls)).toEqual([]);
  });

  it("a token from different arguments is refused", async () => {
    const calls = install(c.routes({ created: false }));
    const client = await connect();
    const preview = parse(await client.callTool({ name: c.tool, arguments: c.args }));
    const other = { ...c.args, ...(c.tool === "create_attachment" ? { file_name: "b.txt" } : c.tool === "create_document_section" ? { content: "<p>y</p>" } : { name: "Other" }) };
    const r = await client.callTool({ name: c.tool, arguments: { ...other, confirm: true, preview_token: preview["preview_token"] } });
    expect(isErr(r)).toBe(true);
    expect(writes(calls)).toEqual([]);
  });

  it("confirm with the card's confirmArgs creates and verifies", async () => {
    const st = { created: false };
    const calls = install(c.routes(st));
    const client = await connect();
    const preview = parse(await client.callTool({ name: c.tool, arguments: c.args }));
    const r = await client.callTool({ name: c.tool, arguments: preview._card.confirmArgs as Record<string, unknown> });
    expect(isErr(r)).toBe(false);
    const w = writes(calls);
    expect(w).toHaveLength(1);
    expect(w[0].url).toMatch(c.write.url);
    expect(w[0].body).toEqual(c.write.body);
    const out = parse(r);
    expect(out["written"]).toBe(true);
    expect((out["verification"] as { verified: boolean }).verified).toBe(true);
    expect(out._card.result?.verified).toBe(true);
  });
});

describe("create previews carry duplicate warnings where cheap", () => {
  it("create_location warns about a same-name location in the organisation", async () => {
    install([{ method: "GET", re: /\/locations\?/, reply: () => ({ body: list([{ id: "2", type: "locations", attributes: { name: "test site" } }]) }) }]);
    const client = await connect();
    const out = parse(await client.callTool({ name: "create_location", arguments: { organization_id: 1, name: "Test Site" } }));
    expect(out._card.warnings.join(" ")).toContain("already exist");
  });

  it("create_document warns about a same-name document", async () => {
    install([{ method: "GET", re: /\/documents\?/, reply: () => ({ body: list([{ id: "2", type: "documents", attributes: { name: "Test Doc" } }]) }) }]);
    const client = await connect();
    const out = parse(await client.callTool({ name: "create_document", arguments: { organization_id: 1, name: "Test Doc", skip_folder_prompt: true } }));
    expect(out._card.warnings.join(" ")).toContain("already exist");
  });
});

// ------------------------------------------------------ metadata / resource ---

describe("tool metadata and the card resource", () => {
  it("every write tool says PREVIEW BY DEFAULT and links the shared card", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    for (const name of CARD_TOOLS) {
      const t = tools.find((x) => x.name === name);
      expect(t, name).toBeDefined();
      expect(t?.description, name).toContain("PREVIEW BY DEFAULT");
      expect(t?._meta?.["ui/resourceUri"], name).toBe("ui://itglue/change-card.html");
      expect((t?._meta?.ui as { resourceUri?: string })?.resourceUri, name).toBe("ui://itglue/change-card.html");
      const props = (t?.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      expect(props["confirm"], name).toBeDefined();
    }
  });

  it("serves ui://itglue/change-card.html as an MCP App", async () => {
    expect(CHANGE_CARD_RESOURCE_URI).toBe("ui://itglue/change-card.html");
    const client = await connect();
    const { resources } = await client.listResources();
    expect(resources.find((r) => r.uri === CHANGE_CARD_RESOURCE_URI)?.mimeType).toBe("text/html;profile=mcp-app");
    const read = await client.readResource({ uri: CHANGE_CARD_RESOURCE_URI });
    expect(read.contents[0].mimeType).toBe("text/html;profile=mcp-app");
    expect(String(read.contents[0].text)).toContain("<html");
  });
});

// ---------------------------------------------- hosts without MCP Apps support ---

describe("hosts without MCP Apps support", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("still get plain JSON: the preview is the legacy fields plus an additive _card", async () => {
    const c = EXISTING[0];
    install(existingRoutes(c).routes);
    const client = await connect();
    const r = await client.callTool({ name: c.tool, arguments: c.args });
    const raw = text(r);
    expect(raw.trimStart().startsWith("{")).toBe(true);
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const { _card, ...legacy } = obj;
    expect(_card).toBeDefined();
    expect(Object.keys(legacy).sort()).toEqual(
      ["changes", "id", "note", "preview", "record", "summary", "updated_at", "updated_at_note", "warnings", "written"].sort()
    );
    expect(legacy["changes"]).toEqual([{ field: "phone", label: "phone", before: "555-0100", after: "555-0199" }]);
  });
});

// ------------------------------------------------ flexible asset tools' cards ---

describe("flexible asset tools carry the same card", () => {
  beforeEach(() => {
    vi.stubEnv("ITGLUE_FA_WRITABLE_TYPE_IDS", "900");
    vi.stubEnv("ITGLUE_FA_CREATE_ORG_IDS", "1");
  });
  afterEach(() => vi.unstubAllEnvs());

  const fieldsBody = {
    data: [
      { id: "1", type: "flexible-asset-fields", attributes: { "name-key": "vendor-name", kind: "Text", required: true, "use-for-title": true } },
      { id: "2", type: "flexible-asset-fields", attributes: { "name-key": "notes", kind: "Textbox" } },
    ],
  };

  it("update_flexible_asset: preview card with confirmArgs, then a result card after the write", async () => {
    let written = false;
    const attrs = () => ({ name: "Fake Vendor", "flexible-asset-type-id": 900, "updated-at": T0, "resource-url": "https://example.itglue.test/fa/700", traits: { "vendor-name": "Fake Vendor", notes: written ? "<p>new</p>" : "<p>old</p>" } });
    const calls = install([
      { method: "GET", re: /\/flexible_asset_types\/900\/relationships\/flexible_asset_fields/, reply: () => ({ body: fieldsBody }) },
      { method: "GET", re: /\/flexible_assets\/700/, reply: () => ({ body: doc("700", "flexible-assets", attrs()) }) },
      { method: "PATCH", re: /\/flexible_assets\/700$/, reply: () => { written = true; return { body: doc("700", "flexible-assets", {}) }; } },
    ]);
    const client = await connect();
    const prev = parse(await client.callTool({ name: "update_flexible_asset", arguments: { id: 700, traits: { notes: "<p>new</p>" } } }));
    expect(writes(calls)).toEqual([]);
    expect(prev._card).toMatchObject({ action: "update", entityType: "flexible asset", recordName: "Fake Vendor", recordUrl: "https://example.itglue.test/fa/700", tool: "update_flexible_asset" });
    expect(prev._card.changes).toEqual([{ field: "notes", label: "notes", before: "<p>old</p>", after: "<p>new</p>" }]);
    expect(prev._card.confirmArgs).toEqual({ id: "700", traits: { notes: "<p>new</p>" }, confirm: true, expected_updated_at: T0 });
    const done = parse(await client.callTool({ name: "update_flexible_asset", arguments: prev._card.confirmArgs as Record<string, unknown> }));
    expect(done["written"]).toBe(true);
    expect(done._card.result?.verified).toBe(true);
  });

  it("create_flexible_asset: preview card carries the token in confirmArgs", async () => {
    install([
      { method: "GET", re: /\/flexible_asset_types\/900\/relationships\/flexible_asset_fields/, reply: () => ({ body: fieldsBody }) },
      { method: "GET", re: /\/organizations\/1$/, reply: () => ({ body: { data: { id: "1", type: "organizations", attributes: { name: "Fake Org" } } } }) },
      { method: "GET", re: /\/flexible_assets\?/, reply: () => ({ body: { data: [] } }) },
    ]);
    const client = await connect();
    const args = { organization_id: 1, flexible_asset_type_id: 900, traits: { "vendor-name": "Fake Vendor" } };
    const prev = parse(await client.callTool({ name: "create_flexible_asset", arguments: args }));
    expect(prev._card).toMatchObject({ action: "create", entityType: "flexible asset", recordName: "Fake Vendor", tool: "create_flexible_asset" });
    expect(prev._card.confirmArgs).toEqual({ ...args, confirm: true, preview_token: prev["preview_token"] });
  });
});

// ------------------------------------------- confirm flag and section stamp ---
//
// A client holding an out-of-date tool schema (no `confirm` declared) sends
// confirm as the STRING "true". That used to be read as "not confirmed" and
// answered with another preview. Now "true" confirms (subject to the usual
// expected_updated_at / preview_token guard) and any other non-boolean value is
// refused outright. Nothing is ever written without the guard passing.

describe.each(EXISTING)("$tool: confirm flag handling", (c) => {
  it('confirm "true" (string) with the preview stamp writes and reports written=true', async () => {
    const calls = install(existingRoutes(c).routes);
    const client = await connect();
    const preview = parse(await client.callTool({ name: c.tool, arguments: c.args }));
    const r = await client.callTool({ name: c.tool, arguments: { ...(preview._card.confirmArgs as Record<string, unknown>), confirm: "true" } });
    expect(isErr(r)).toBe(false);
    expect(writes(calls)).toHaveLength(1);
    expect(parse(r)["written"]).toBe(true);
  });

  it('confirm "true" (string) without expected_updated_at is refused and writes nothing', async () => {
    const calls = install(existingRoutes(c).routes);
    const client = await connect();
    const r = await client.callTool({ name: c.tool, arguments: { ...c.args, confirm: "true" } });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("expected_updated_at");
    expect(writes(calls)).toEqual([]);
  });

  it.each([1, "yes", "TRUE", {}])("confirm=%j is refused and writes nothing", async (bad) => {
    const calls = install(existingRoutes(c).routes);
    const client = await connect();
    const r = await client.callTool({ name: c.tool, arguments: { ...c.args, confirm: bad, expected_updated_at: stampFor(c) } });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("nothing was written");
    expect(writes(calls)).toEqual([]);
  });

  it('confirm=false and confirm="false" both preview and write nothing', async () => {
    const calls = install(existingRoutes(c).routes);
    const client = await connect();
    for (const v of [false, "false"]) {
      const out = parse(await client.callTool({ name: c.tool, arguments: { ...c.args, confirm: v } }));
      expect(out["written"]).toBe(false);
    }
    expect(writes(calls)).toEqual([]);
  });
});

describe.each(CREATES)("$tool: confirm flag handling", (c) => {
  it('confirm "true" (string) with the preview_token creates and reports written=true', async () => {
    const calls = install(c.routes({ created: false }));
    const client = await connect();
    const preview = parse(await client.callTool({ name: c.tool, arguments: c.args }));
    const r = await client.callTool({ name: c.tool, arguments: { ...(preview._card.confirmArgs as Record<string, unknown>), confirm: "true" } });
    expect(isErr(r)).toBe(false);
    expect(writes(calls)).toHaveLength(1);
    expect(parse(r)["written"]).toBe(true);
  });

  it("a non-boolean confirm is refused and writes nothing", async () => {
    const calls = install(c.routes({ created: false }));
    const client = await connect();
    const preview = parse(await client.callTool({ name: c.tool, arguments: c.args }));
    const r = await client.callTool({ name: c.tool, arguments: { ...c.args, confirm: "yes", preview_token: preview["preview_token"] } });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("nothing was written");
    expect(writes(calls)).toEqual([]);
  });
});

describe("flexible asset tools: confirm flag handling", () => {
  beforeEach(() => {
    vi.stubEnv("ITGLUE_FA_WRITABLE_TYPE_IDS", "900");
    vi.stubEnv("ITGLUE_FA_CREATE_ORG_IDS", "1");
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(["update_flexible_asset", "create_flexible_asset"])("%s refuses a non-boolean confirm before any request", async (tool) => {
    const calls = install([]);
    const client = await connect();
    const args = tool === "update_flexible_asset"
      ? { id: 700, traits: { notes: "x" }, confirm: "yes", expected_updated_at: T0 }
      : { organization_id: 1, flexible_asset_type_id: 900, traits: { "vendor-name": "Fake Vendor" }, confirm: "yes", preview_token: "1.ab" };
    const r = await client.callTool({ name: tool, arguments: args });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("nothing was written");
    expect(calls).toEqual([]);
  });
});

describe("document sections: the guard does not rely on updated-at", () => {
  // IT Glue leaves a section's updated-at unchanged when its content is edited.
  const path = /\/documents\/7\/relationships\/sections\/9$/;
  const section = (content: string) => doc("9", "document-sections", { content, "resource-type": "Document::Text", "updated-at": T0 });

  it("a preview made stale by an edit that left updated-at unchanged is refused", async () => {
    let current = "<p>old</p>";
    const calls = install([
      { method: "GET", re: path, reply: () => ({ body: section(current) }) },
      { method: "PATCH", re: path, reply: () => ({ body: section(current) }) },
    ]);
    const client = await connect();
    const preview = parse(await client.callTool({ name: "update_document_section", arguments: { document_id: 7, section_id: 9, content: "<p>mine</p>" } }));
    current = "<p>someone else's edit</p>"; // same updated-at
    const r = await client.callTool({ name: "update_document_section", arguments: preview._card.confirmArgs as Record<string, unknown> });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("Nothing was written");
    expect(writes(calls)).toEqual([]);
  });

  it("a bare updated-at timestamp is not accepted as the section's stamp", async () => {
    const calls = install([{ method: "GET", re: path, reply: () => ({ body: section("<p>old</p>") }) }]);
    const client = await connect();
    const r = await client.callTool({
      name: "update_document_section",
      arguments: { document_id: 7, section_id: 9, content: "<p>new</p>", confirm: true, expected_updated_at: T0 },
    });
    expect(isErr(r)).toBe(true);
    expect(writes(calls)).toEqual([]);
  });

  it("delete_document_section is guarded the same way", async () => {
    let current = "<p>old</p>";
    const calls = install([{ method: "GET", re: path, reply: () => ({ body: section(current) }) }]);
    const client = await connect();
    const preview = parse(await client.callTool({ name: "delete_document_section", arguments: { document_id: 7, section_id: 9 } }));
    current = "<p>changed since the preview</p>";
    const r = await client.callTool({ name: "delete_document_section", arguments: preview._card.confirmArgs as Record<string, unknown> });
    expect(isErr(r)).toBe(true);
    expect(writes(calls)).toEqual([]);
  });
});

describe("every guarded write tool declares its control arguments", () => {
  it("confirm (boolean) plus expected_updated_at or preview_token is in the inputSchema", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    for (const name of CARD_TOOLS) {
      const t = tools.find((x) => x.name === name);
      const props = (t?.inputSchema as { properties?: Record<string, { type?: unknown }> }).properties ?? {};
      expect(props["confirm"]?.type, name).toBe("boolean");
      const guard = name.startsWith("create_") || name === "delete_configuration_interface" ? "preview_token" : "expected_updated_at";
      expect(props[guard]?.type, `${name}.${guard}`).toBe("string");
    }
  });
});

describe.each(CREATES)("$tool: a preview_token creates at most once", (c) => {
  it("confirming the same preview twice creates once and refuses the second", async () => {
    const calls = install(c.routes({ created: false }));
    const client = await connect();
    const preview = parse(await client.callTool({ name: c.tool, arguments: c.args }));
    const confirmArgs = preview._card.confirmArgs as Record<string, unknown>;
    const first = await client.callTool({ name: c.tool, arguments: confirmArgs });
    expect(isErr(first)).toBe(false);
    const second = await client.callTool({ name: c.tool, arguments: confirmArgs });
    expect(isErr(second)).toBe(true);
    expect(text(second)).toContain("already been used");
    expect(writes(calls)).toHaveLength(1);
  });
});

describe("document section writes verify against IT Glue's rewritten HTML", () => {
  const path = /\/documents\/7\/relationships\/sections\/9$/;
  it("a write whose stored markup differs only in formatting is verified, not reported as failed", async () => {
    let stored = "<p>old</p>";
    const section = () => doc("9", "document-sections", { content: stored, "resource-type": "Document::Text", "updated-at": T0 });
    const calls = install([
      { method: "GET", re: path, reply: () => ({ body: section() }) },
      { method: "PATCH", re: path, reply: () => { stored = '<p class="x">Tom &amp; Jerry<br/>  ok</p>'; return { body: section() }; } },
    ]);
    const client = await connect();
    const preview = parse(await client.callTool({ name: "update_document_section", arguments: { document_id: 7, section_id: 9, content: "<p>Tom & Jerry<br> ok</p>" } }));
    const r = await client.callTool({ name: "update_document_section", arguments: preview._card.confirmArgs as Record<string, unknown> });
    expect(isErr(r)).toBe(false);
    expect(writes(calls)).toHaveLength(1);
    const out = parse(r);
    expect(out["written"]).toBe(true);
    expect((out["verification"] as { verified: boolean }).verified).toBe(true);
  });

  it("a write whose stored text really differs is still reported as written but unverified", async () => {
    let stored = "<p>old</p>";
    const section = () => doc("9", "document-sections", { content: stored, "resource-type": "Document::Text", "updated-at": T0 });
    install([
      { method: "GET", re: path, reply: () => ({ body: section() }) },
      { method: "PATCH", re: path, reply: () => { stored = "<p>something else</p>"; return { body: section() }; } },
    ]);
    const client = await connect();
    const preview = parse(await client.callTool({ name: "update_document_section", arguments: { document_id: 7, section_id: 9, content: "<p>new</p>" } }));
    const r = await client.callTool({ name: "update_document_section", arguments: preview._card.confirmArgs as Record<string, unknown> });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("WRITE APPLIED BUT VERIFICATION FAILED");
    expect(parse(r)["written"]).toBe(true);
  });
});
