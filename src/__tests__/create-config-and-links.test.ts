/**
 * create_configuration and create_related_items (all IDs and names are made up).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../mcp-server.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { unwrapUntrusted } from "./unwrap.js";

async function connect(): Promise<Client> {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "create-config-links-test", version: "1.0.0" });
  await client.connect(c);
  return client;
}

interface Route { method: string; re: RegExp; reply: (n: number) => { status?: number; body?: unknown } }
interface Call { method: string; url: string; body?: Record<string, unknown> }

function install(routes: Route[]): Call[] {
  const counts = new Map<Route, number>();
  const calls: Call[] = [];
  mockFetch.mockImplementation((url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const u = decodeURIComponent(String(url));
    calls.push({ method, url: u, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined });
    const r = routes.find((x) => x.method === method && x.re.test(u));
    const out = r ? (() => { const n = counts.get(r) ?? 0; counts.set(r, n + 1); return r.reply(n); })() : { status: 500, body: { errors: [{ detail: `no route ${method} ${u}` }] } };
    const status = out.status ?? 200;
    return Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(out.body ?? null), text: () => Promise.resolve(JSON.stringify(out.body ?? null)) });
  });
  return calls;
}

const rec = (id: string, type: string, attributes: Record<string, unknown>, included?: unknown[]) => ({ data: { id, type, attributes }, ...(included ? { included } : {}) });
const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");
const text = (r: unknown) => unwrapUntrusted((r as { content: Array<{ text: string }> }).content[0].text);
const isErr = (r: unknown) => (r as { isError?: boolean }).isError === true;
const parse = (r: unknown) => JSON.parse(text(r)) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

beforeEach(() => { mockFetch.mockReset(); vi.stubEnv("ITGLUE_CONFIG_WRITE_ENABLED", "true"); });
afterEach(() => { vi.unstubAllEnvs(); });

// ------------------------------------------------------ create_configuration ---

const CFG = { organization_id: 1, name: "test-switch-01", configuration_type_id: 7, serial_number: "SN-0001" };

function cfgRoutes(existing: unknown[] = []): Route[] {
  return [
    { method: "GET", re: /\/configurations\?/, reply: () => ({ body: { data: existing } }) },
    { method: "POST", re: /\/organizations\/1\/relationships\/configurations$/, reply: () => ({ status: 201, body: rec("55", "configurations", { name: "test-switch-01" }) }) },
    { method: "GET", re: /\/configurations\/55$/, reply: () => ({ body: rec("55", "configurations", { name: "test-switch-01", "serial-number": "SN-0001", "configuration-type-id": 7 }) }) },
  ];
}

describe("create_configuration", () => {
  it("is advertised as a non-destructive write", async () => {
    const { tools } = await (await connect()).listTools();
    const t = tools.find((x) => x.name === "create_configuration");
    expect(t?.annotations?.readOnlyHint).toBe(false);
    expect(t?.annotations?.destructiveHint).toBe(false);
  });

  it("is refused when the kill switch is off", async () => {
    vi.stubEnv("ITGLUE_CONFIG_WRITE_ENABLED", "");
    const calls = install(cfgRoutes());
    const r = await (await connect()).callTool({ name: "create_configuration", arguments: CFG });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("ITGLUE_CONFIG_WRITE_ENABLED");
    expect(calls).toEqual([]);
  });

  it("previews with a token and writes nothing", async () => {
    const calls = install(cfgRoutes());
    const out = parse(await (await connect()).callTool({ name: "create_configuration", arguments: CFG }));
    expect(out["preview"]).toBe(true);
    expect(typeof out["preview_token"]).toBe("string");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses confirm without a token", async () => {
    const calls = install(cfgRoutes());
    const r = await (await connect()).callTool({ name: "create_configuration", arguments: { ...CFG, confirm: true } });
    expect(isErr(r)).toBe(true);
    expect(writes(calls)).toEqual([]);
  });

  it("creates with a token, verifies, and the token is single-use", async () => {
    const calls = install(cfgRoutes());
    const client = await connect();
    const preview = parse(await client.callTool({ name: "create_configuration", arguments: CFG }));
    const confirmArgs = { ...CFG, confirm: true, preview_token: preview["preview_token"] };
    const r = await client.callTool({ name: "create_configuration", arguments: confirmArgs });
    expect(isErr(r)).toBe(false);
    expect(parse(r)["verification"].verified).toBe(true);
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0].body).toEqual({ data: { type: "configurations", attributes: { name: "test-switch-01", configuration_type_id: 7, serial_number: "SN-0001" } } });
    const again = await client.callTool({ name: "create_configuration", arguments: confirmArgs });
    expect(isErr(again)).toBe(true);
    expect(writes(calls)).toHaveLength(1);
  });

  it.each([
    ["unknown key", { bogus: "x" }],
    ["restricted", { restricted: true }],
    ["sync linkage", { psa_id: "9" }],
  ])("refuses %s", async (_n, extra) => {
    const calls = install(cfgRoutes());
    const r = await (await connect()).callTool({ name: "create_configuration", arguments: { ...CFG, ...extra } });
    expect(isErr(r)).toBe(true);
    expect(calls).toEqual([]);
  });

  it("requires name and configuration_type_id", async () => {
    install(cfgRoutes());
    const client = await connect();
    expect(isErr(await client.callTool({ name: "create_configuration", arguments: { organization_id: 1, configuration_type_id: 7 } }))).toBe(true);
    expect(isErr(await client.callTool({ name: "create_configuration", arguments: { organization_id: 1, name: "x" } }))).toBe(true);
  });

  it("warns about duplicates by name and serial number", async () => {
    install(cfgRoutes([{ id: "9", type: "configurations", attributes: { name: "TEST-SWITCH-01", "serial-number": "sn-0001" } }]));
    const out = parse(await (await connect()).callTool({ name: "create_configuration", arguments: CFG }));
    const w = (out["warnings"] as string[]).join(" ");
    expect(w).toContain('named "test-switch-01" already exist');
    expect(w).toContain("serial number");
  });
});

// ------------------------------------------------------- create_related_items ---

const REL = { resource_type: "configurations", resource_id: 3, items: [{ destination_type: "passwords", destination_id: 8, notes: "admin login" }, { destination_type: "documents", destination_id: 4 }] };

function relRoutes(over: Partial<Record<string, unknown>> = {}, sourceIncluded: unknown[] = []): Route[] {
  let linked = false;
  return [
    {
      method: "GET", re: /\/configurations\/3(\?|$)/,
      reply: () => ({ body: rec("3", "configurations", { name: "test-switch-01", "organization-id": 1 }, linked ? [{ id: "l1", type: "related-items", attributes: { "destination-id": 8, "destination-type": "Password" } }, { id: "l2", type: "related-items", attributes: { "destination-id": 4, "destination-type": "Document" } }] : sourceIncluded) }),
    },
    { method: "GET", re: /\/passwords\/8(\?|$)/, reply: () => ({ body: rec("8", "passwords", { name: "Switch admin", username: "admin", "organization-id": 1, password: "SHOULD-NEVER-APPEAR", ...(over["password"] as object) }) }) },
    { method: "GET", re: /\/documents\/4(\?|$)/, reply: () => ({ body: rec("4", "documents", { name: "Switch runbook", "organization-id": (over["docOrg"] as number) ?? 1, restricted: over["docRestricted"] === true }) }) },
    { method: "POST", re: /\/configurations\/3\/relationships\/related_items$/, reply: () => { linked = true; return { status: 201, body: rec("l1", "related-items", {}) }; } },
  ];
}

describe("create_related_items", () => {
  it("previews every link, flags nothing, and writes nothing", async () => {
    const calls = install(relRoutes());
    const raw = text(await (await connect()).callTool({ name: "create_related_items", arguments: REL }));
    const out = JSON.parse(raw);
    expect(out["preview"]).toBe(true);
    expect(writes(calls)).toEqual([]);
    const afters = (out["changes"] as Array<{ after: string }>).map((c) => c.after);
    expect(afters[0]).toBe("test-switch-01 → Password \"Switch admin\" (id 8), username: admin | notes: admin login");
    expect(afters[1]).toContain("Document \"Switch runbook\"");
  });

  it("never requests or echoes a password value", async () => {
    const calls = install(relRoutes());
    const raw = text(await (await connect()).callTool({ name: "create_related_items", arguments: REL }));
    expect(raw).not.toContain("SHOULD-NEVER-APPEAR");
    expect(calls.some((c) => /show_password/.test(c.url))).toBe(false);
  });

  it("refuses confirm without a token", async () => {
    const calls = install(relRoutes());
    const r = await (await connect()).callTool({ name: "create_related_items", arguments: { ...REL, confirm: true } });
    expect(isErr(r)).toBe(true);
    expect(writes(calls)).toEqual([]);
  });

  it("creates with a token, verifies the links, and the token is single-use", async () => {
    const calls = install(relRoutes());
    const client = await connect();
    const preview = parse(await client.callTool({ name: "create_related_items", arguments: REL }));
    const confirmArgs = { ...REL, confirm: true, preview_token: preview["preview_token"] };
    const r = await client.callTool({ name: "create_related_items", arguments: confirmArgs });
    expect(isErr(r)).toBe(false);
    expect(parse(r)["verification"].verified).toBe(true);
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0].body).toEqual({
      data: [
        { type: "related_items", attributes: { destination_id: "8", destination_type: "Password", notes: "admin login" } },
        { type: "related_items", attributes: { destination_id: "4", destination_type: "Document" } },
      ],
    });
    expect(isErr(await client.callTool({ name: "create_related_items", arguments: confirmArgs }))).toBe(true);
    expect(writes(calls)).toHaveLength(1);
  });

  it("refuses a destination in another organisation", async () => {
    const calls = install(relRoutes({ docOrg: 2 }));
    const r = await (await connect()).callTool({ name: "create_related_items", arguments: REL });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("different organisation");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses a restricted destination", async () => {
    const calls = install(relRoutes({ docRestricted: true }));
    const r = await (await connect()).callTool({ name: "create_related_items", arguments: REL });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("restricted");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses a destination that cannot be read", async () => {
    const routes = relRoutes().filter((r) => !/documents/.test(String(r.re)));
    const calls = install(routes);
    const r = await (await connect()).callTool({ name: "create_related_items", arguments: REL });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("could not be read");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an unsupported type and bad item counts", async () => {
    const calls = install(relRoutes());
    const client = await connect();
    const bad = { ...REL, items: [{ destination_type: "tickets", destination_id: 1 }] };
    expect(isErr(await client.callTool({ name: "create_related_items", arguments: bad }))).toBe(true);
    expect(isErr(await client.callTool({ name: "create_related_items", arguments: { ...REL, resource_type: "folders" } }))).toBe(true);
    expect(isErr(await client.callTool({ name: "create_related_items", arguments: { ...REL, items: [] } }))).toBe(true);
    const many = Array.from({ length: 26 }, (_, i) => ({ destination_type: "documents", destination_id: i + 1 }));
    expect(isErr(await client.callTool({ name: "create_related_items", arguments: { ...REL, items: many } }))).toBe(true);
    expect(calls).toEqual([]);
  });

  it("flags a link that already exists", async () => {
    install(relRoutes({}, [{ id: "l9", type: "related-items", attributes: { "destination-id": 4, "destination-type": "Document" } }]));
    const out = parse(await (await connect()).callTool({ name: "create_related_items", arguments: REL }));
    expect((out["warnings"] as string[]).join(" ")).toContain("already exists");
  });
});
