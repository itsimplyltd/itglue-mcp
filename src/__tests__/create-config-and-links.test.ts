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

  const NAMED = { ...CFG, location_id: 501, contact_id: 601 };
  const namedRoutes = (locOrg = 1): Route[] => [
    ...cfgRoutes(),
    { method: "GET", re: /\/organizations\/1$/, reply: () => ({ body: rec("1", "organizations", { name: "Test Org" }) }) },
    { method: "GET", re: /\/configuration_types\/7$/, reply: () => ({ body: rec("7", "configuration-types", { name: "Laptop" }) }) },
    { method: "GET", re: /\/locations\/501$/, reply: () => ({ body: rec("501", "locations", { name: "Head Office", "organization-id": locOrg }) }) },
    { method: "GET", re: /\/contacts\/601$/, reply: () => ({ body: rec("601", "contacts", { name: "Test Person", "organization-id": 1 }) }) },
  ];

  it("shows resolved names instead of bare ids in the preview", async () => {
    install(namedRoutes());
    const out = parse(await (await connect()).callTool({ name: "create_configuration", arguments: NAMED }));
    const rows = out["changes"] as Array<{ label: string; after: string }>;
    const by = (l: string) => rows.find((r) => r.label === l)?.after;
    expect(by("configuration type")).toBe("Laptop (7)");
    expect(by("location")).toBe("Head Office (501)");
    expect(by("contact")).toBe("Test Person (601)");
    expect(by("organization")).toBe("Test Org (1)");
    expect(rows.some((r) => / id$/.test(r.label))).toBe(false);
  });

  it("keeps the id and warns when an id cannot be found", async () => {
    install(namedRoutes().filter((r) => !/configuration_types/.test(String(r.re))));
    const out = parse(await (await connect()).callTool({ name: "create_configuration", arguments: NAMED }));
    expect((out["warnings"] as string[]).join(" ")).toContain("configuration_type_id 7 could not be found");
    expect((out["changes"] as Array<{ field: string; after: string }>).find((r) => r.field === "configuration_type_id")?.after).toBe("7");
  });

  it("refuses a location in another organisation", async () => {
    const calls = install(namedRoutes(2));
    const r = await (await connect()).callTool({ name: "create_configuration", arguments: NAMED });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("different organisation");
    expect(text(r)).toContain("Nothing was written");
    expect(writes(calls)).toEqual([]);
  });

  it.each([
    ["location_id", "locations", "501"],
    ["contact_id", "contacts", "601"],
  ])("fails closed on %s when the lookup throws or the record has no organisation", async (field, path, id) => {
    const re = new RegExp(`/${path}/${id}$`);
    for (const reply of [
      () => ({ status: 500, body: { errors: [{ detail: "boom" }] } }),
      () => ({ body: rec(id, path, { name: "No Org" }) }),
    ]) {
      const base = namedRoutes().filter((r) => !re.test(String(r.re).replace(/\\/g, "")));
      const calls = install([{ method: "GET", re, reply }, ...base]);
      const client = await connect();
      const r = await client.callTool({ name: "create_configuration", arguments: NAMED });
      expect(isErr(r)).toBe(true);
      expect(text(r)).toContain(field);
      expect(text(r)).toContain("Nothing was written");
      const c = await client.callTool({ name: "create_configuration", arguments: { ...NAMED, confirm: true, preview_token: "x" } });
      expect(isErr(c)).toBe(true);
      expect(writes(calls)).toEqual([]);
    }
  });

  it("accepts the preview token on confirm and writes only the raw ids", async () => {
    const calls = install([
      { method: "GET", re: /\/configurations\/55$/, reply: () => ({ body: rec("55", "configurations", { name: "test-switch-01", "serial-number": "SN-0001", "configuration-type-id": 7, "location-id": 501, "contact-id": 601 }) }) },
      ...namedRoutes(),
    ]);
    const client = await connect();
    const preview = parse(await client.callTool({ name: "create_configuration", arguments: NAMED }));
    const r = await client.callTool({ name: "create_configuration", arguments: { ...NAMED, confirm: true, preview_token: preview["preview_token"] } });
    expect(isErr(r)).toBe(false);
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0].body).toEqual({ data: { type: "configurations", attributes: { name: "test-switch-01", configuration_type_id: 7, serial_number: "SN-0001", location_id: 501, contact_id: 601 } } });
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

/** A related-items record in the real IT Glue JSON:API shape (kebab-case attributes). */
const realLink = (id: string, destType: string, destId: number) => ({
  id, type: "related-items",
  attributes: { notes: null, "source-type": "Configuration", "source-name": "test-switch-01", "source-id": 3, "destination-type": destType, "destination-name": "dest", "destination-id": destId },
});

function relRoutes(over: Partial<Record<string, unknown>> = {}, sourceIncluded: unknown[] = []): Route[] {
  let linked = false;
  return [
    {
      method: "GET", re: /\/configurations\/3(\?|$)/,
      reply: () => ({ body: rec("3", "configurations", { name: "test-switch-01", "organization-id": 1 }, linked ? [{ id: "l1", type: "related-items", attributes: { "destination-id": 8, "destination-type": "Password" } }, { id: "l2", type: "related-items", attributes: { "destination-id": 4, "destination-type": "Document" } }] : sourceIncluded) }),
    },
    { method: "GET", re: /\/passwords\/8(\?|$)/, reply: () => ({ body: rec("8", "passwords", { name: "Switch admin", username: "admin", "organization-id": 1, password: "SHOULD-NEVER-APPEAR", ...(over["password"] as object) }) }) },
    { method: "GET", re: /\/documents\/4(\?|$)/, reply: () => ({ body: rec("4", "documents", { name: "Switch runbook", "organization-id": (over["docOrg"] as number) ?? 1, restricted: over["docRestricted"] === true }) }) },
    { method: "POST", re: /\/configurations\/3\/relationships\/related_items$/, reply: () => { linked = true; return { status: 201, body: { data: (over["postRecords"] as unknown[]) ?? [realLink("l1", "Password", 8), realLink("l2", "Document", 4)] } }; } },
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
    const pwGets = calls.filter((c) => c.method === "GET" && /\/passwords\//.test(c.url));
    expect(pwGets.length).toBeGreaterThan(0);
    for (const c of pwGets) expect(c.url).toContain("show_password=false");
  });

  it("never returns a password value in preview or confirm results, as destination or source", async () => {
    const SECRET = "SHOULD-NEVER-APPEAR";
    const pw = rec("8", "passwords", { name: "Switch admin", username: "admin", "organization-id": 1, password: SECRET, "otp-secret": SECRET });
    let linked = false;
    const calls = install([
      { method: "GET", re: /\/passwords\/8(\?|$)/, reply: () => ({ body: { ...pw, included: linked ? [{ id: "l1", type: "related-items", attributes: { "destination-id": 4, "destination-type": "Document" } }] : [] } }) },
      { method: "GET", re: /\/documents\/4(\?|$)/, reply: () => ({ body: rec("4", "documents", { name: "Switch runbook", "organization-id": 1 }) }) },
      { method: "POST", re: /\/passwords\/8\/relationships\/related_items$/, reply: () => { linked = true; return { status: 201, body: { data: [realLink("l1", "Document", 4)] } }; } },
    ]);
    const client = await connect();
    const args = { resource_type: "passwords", resource_id: 8, items: [{ destination_type: "documents", destination_id: 4 }] };
    const previewRaw = text(await client.callTool({ name: "create_related_items", arguments: args }));
    expect(previewRaw).not.toContain(SECRET);
    const token = JSON.parse(previewRaw)["preview_token"];
    const done = await client.callTool({ name: "create_related_items", arguments: { ...args, confirm: true, preview_token: token } });
    expect(isErr(done)).toBe(false);
    expect(text(done)).not.toContain(SECRET);
    for (const c of calls.filter((x) => x.method === "GET" && /\/passwords\//.test(x.url))) expect(c.url).toContain("show_password=false");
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

  const confirmed = async (client: Client) => {
    const preview = parse(await client.callTool({ name: "create_related_items", arguments: REL }));
    return client.callTool({ name: "create_related_items", arguments: { ...REL, confirm: true, preview_token: preview["preview_token"] } });
  };

  it("reports every created record from a two-record POST response and verifies", async () => {
    install(relRoutes());
    const r = await confirmed(await connect());
    expect(isErr(r)).toBe(false);
    const out = parse(r);
    expect(out["verification"].verified).toBe(true);
    expect(out["related_items"]).toHaveLength(2);
    expect(out["related_items"].map((x: { id: string }) => x.id)).toEqual(["l1", "l2"]);
  });

  it("verifies from a re-read whose related items come back via relationships and included", async () => {
    let linked = false;
    const routes = relRoutes().map((r) => r.method === "POST" ? { ...r, reply: (n: number) => { linked = true; return r.reply(n); } } : r);
    const src = routes.findIndex((r) => r.method === "GET" && /configurations\\\/3/.test(String(r.re)));
    routes[src] = {
      method: "GET", re: /\/configurations\/3(\?|$)/,
      reply: () => ({ body: {
        data: { id: "3", type: "configurations", attributes: { name: "test-switch-01", "organization-id": 1 }, relationships: linked ? { "related-items": { data: [{ id: "l1", type: "related-items" }, { id: "l2", type: "related-items" }] } } : {} },
        included: linked ? [realLink("l1", "Password", 8), realLink("l2", "Document", 4)] : [],
      } }),
    };
    install(routes);
    const r = await confirmed(await connect());
    expect(isErr(r)).toBe(false);
    expect(parse(r)["verification"].verified).toBe(true);
  });

  it("falls back to the relationships endpoint when the include lists nothing", async () => {
    const routes = relRoutes();
    routes[0] = { method: "GET", re: /\/configurations\/3(\?|$)/, reply: () => ({ body: rec("3", "configurations", { name: "test-switch-01", "organization-id": 1 }) }) };
    routes.push({ method: "GET", re: /\/configurations\/3\/relationships\/related_items/, reply: () => ({ body: { data: [realLink("l1", "Password", 8), realLink("l2", "Document", 4)] } }) });
    install(routes);
    const r = await confirmed(await connect());
    expect(isErr(r)).toBe(false);
    expect(parse(r)["verification"].verified).toBe(true);
  });

  it("is NOT verified when the re-read cannot list related items, even if the POST response confirms", async () => {
    const routes = relRoutes();
    routes[0] = { method: "GET", re: /\/configurations\/3(\?|$)/, reply: () => ({ body: rec("3", "configurations", { name: "test-switch-01", "organization-id": 1 }) }) };
    install(routes);
    const r = await confirmed(await connect());
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("UNVERIFIED");
  });

  it("fails verification when the POST response lacks a requested link", async () => {
    install(relRoutes({ postRecords: [realLink("l1", "Password", 8)] }));
    const r = await confirmed(await connect());
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("not in IT Glue's create response");
    expect(text(r)).toContain("Document 4");
  });

  it("warns on a duplicate when the source lists the link under camelCase attributes", async () => {
    install(relRoutes({}, [{ id: "l9", type: "related-items", attributes: { destinationId: 4, destinationType: "Document" } }]));
    const out = parse(await (await connect()).callTool({ name: "create_related_items", arguments: REL }));
    expect((out["warnings"] as string[]).join(" ")).toContain("already exists");
  });

  it("re-reads a password source without its value", async () => {
    const SECRET = "SHOULD-NEVER-APPEAR";
    const calls = install([
      { method: "GET", re: /\/passwords\/8(\?|$)/, reply: () => ({ body: { data: { id: "8", type: "passwords", attributes: { name: "Switch admin", username: "admin", "organization-id": 1, password: SECRET } }, included: [] } }) },
      { method: "GET", re: /\/passwords\/8\/relationships\/related_items/, reply: () => ({ body: { data: [{ ...realLink("l1", "Document", 4), attributes: { ...realLink("l1", "Document", 4).attributes, password: SECRET } }] } }) },
      { method: "GET", re: /\/documents\/4(\?|$)/, reply: () => ({ body: rec("4", "documents", { name: "Switch runbook", "organization-id": 1 }) }) },
      { method: "POST", re: /\/passwords\/8\/relationships\/related_items$/, reply: () => ({ status: 201, body: { data: [realLink("l1", "Document", 4)] } }) },
    ]);
    const args = { resource_type: "passwords", resource_id: 8, items: [{ destination_type: "documents", destination_id: 4 }] };
    const client = await connect();
    const preview = parse(await client.callTool({ name: "create_related_items", arguments: args }));
    const r = await client.callTool({ name: "create_related_items", arguments: { ...args, confirm: true, preview_token: preview["preview_token"] } });
    expect(isErr(r)).toBe(false);
    expect(text(r)).not.toContain(SECRET);
    for (const c of calls.filter((x) => x.method === "GET" && /passwords\/8/.test(x.url))) expect(c.url).toContain("show_password=false");
  });
});

// ------------------------------------- real read-back shape (resource-type-name) ---

/** A related-items entry as IT Glue returns it on the include and the relationships endpoint. */
const readLink = (id: string, typeName: string, destId: number) => ({
  id, type: "related-items",
  attributes: { "resource-id": destId, "resource-url": `https://example.invalid/${destId}`, "resource-type-name": typeName, notes: null, name: "dest", archived: false },
});
const srcBare = () => rec("3", "configurations", { name: "test-switch-01", "organization-id": 1 });

describe("create_related_items read-back in the real IT Glue shape", () => {
  const confirmed = async (client: Client) => {
    const preview = parse(await client.callTool({ name: "create_related_items", arguments: REL }));
    return client.callTool({ name: "create_related_items", arguments: { ...REL, confirm: true, preview_token: preview["preview_token"] } });
  };
  const withShow = (reply: Route["reply"]): Route[] => {
    const routes = relRoutes();
    routes[0] = { method: "GET", re: /\/configurations\/3(\?|$)/, reply };
    return routes;
  };

  it("verifies from included entries that carry resource-type-name", async () => {
    const routes = relRoutes();
    const post = routes[3];
    let linked = false;
    routes[0] = { method: "GET", re: /\/configurations\/3(\?|$)/, reply: () => ({ body: rec("3", "configurations", { name: "test-switch-01", "organization-id": 1 }, linked ? [readLink("l1", "Password", 8), readLink("l2", "Document", 4)] : []) }) };
    routes[3] = { ...post, reply: (n) => { linked = true; return post.reply(n); } };
    install(routes);
    const r = await confirmed(await connect());
    expect(isErr(r)).toBe(false);
    expect(parse(r)["verification"].verified).toBe(true);
  });

  it("verifies via the relationships endpoint when the show include lists nothing", async () => {
    const routes = withShow(() => ({ body: srcBare() }));
    routes.push({ method: "GET", re: /\/configurations\/3\/relationships\/related_items/, reply: () => ({ body: { data: [readLink("l1", "Password", 8), readLink("l2", "Document", 4)] } }) });
    install(routes);
    const r = await confirmed(await connect());
    expect(isErr(r)).toBe(false);
    expect(parse(r)["verification"].verified).toBe(true);
  });

  it("warns in the preview when an existing link is listed with resource-type-name", async () => {
    install(relRoutes({}, [readLink("l9", "Document", 4)]));
    const out = parse(await (await connect()).callTool({ name: "create_related_items", arguments: REL }));
    expect((out["warnings"] as string[]).join(" ")).toContain("already exists");
  });

  it.each(["documents", "Documents", "DOCUMENT", "document"])("matches the type name %s", async (name) => {
    install(relRoutes({}, [readLink("l9", name, 4)]));
    const out = parse(await (await connect()).callTool({ name: "create_related_items", arguments: REL }));
    expect((out["warnings"] as string[]).join(" ")).toContain("already exists");
  });

  it.each(["flexible_assets", "Flexible Asset", "FlexibleAssets"])("matches the multi-word type name %s", async (name) => {
    const args = { ...REL, items: [{ destination_type: "flexible_assets", destination_id: 12 }] };
    const routes = relRoutes({}, [readLink("l9", name, 12)]);
    routes.push({ method: "GET", re: /\/flexible_assets\/12(\?|$)/, reply: () => ({ body: rec("12", "flexible-assets", { name: "fa", "organization-id": 1 }) }) });
    install(routes);
    const out = parse(await (await connect()).callTool({ name: "create_related_items", arguments: args }));
    expect((out["warnings"] as string[]).join(" ")).toContain("already exists");
  });

  it("reports only status and titles of failed reads, never the body or detail", async () => {
    const LEAK = "SECRET-DETAIL-VALUE-xyz";
    const routes = relRoutes();
    routes.push({ method: "GET", re: /\/configurations\/3\/relationships\/related_items/, reply: () => ({ status: 500, body: { errors: [{ title: "Internal error", detail: LEAK }], extra: LEAK } }) });
    // The pre-write reads must succeed; only the re-read after the POST fails.
    let written = false;
    routes[0] = { method: "GET", re: /\/configurations\/3(\?|$)/, reply: () => (written ? { status: 404, body: { errors: [{ title: "Record not found", detail: `echo ${LEAK}` }] } } : { body: srcBare() }) };
    const post = routes[3];
    routes[3] = { ...post, reply: (n) => { written = true; return post.reply(n); } };
    install(routes);
    const r = await confirmed(await connect());
    expect(isErr(r)).toBe(true);
    const t = text(r);
    expect(t).toContain("UNVERIFIED");
    expect(t).toContain('show: HTTP 404 "Record not found"');
    expect(t).toContain('relationships endpoint: HTTP 500 "Internal error"');
    expect(t).not.toContain(LEAK);
  });

  it("stays UNVERIFIED (error) when nothing can be listed, with a network failure reported without its message", async () => {
    const routes = withShow(() => ({ body: srcBare() }));
    install(routes);
    const base = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation((url: string, init?: RequestInit) => (/relationships\/related_items/.test(String(url)) && (init?.method ?? "GET") === "GET" ? Promise.reject(new Error("connect ECONNREFUSED 10.0.0.1")) : base(url, init)));
    const r = await confirmed(await connect());
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("UNVERIFIED");
    expect(text(r)).toContain("relationships endpoint: network error");
    expect(text(r)).not.toContain("ECONNREFUSED");
  });

  it("names a failed read in the not-found message when the other read succeeds without the link", async () => {
    const LEAK = "SECRET-DETAIL-VALUE-abc";
    const routes = relRoutes();
    routes.push({ method: "GET", re: /\/configurations\/3\/relationships\/related_items/, reply: () => ({ body: { data: [readLink("l1", "Document", 4)] } }) });
    let written = false;
    routes[0] = { method: "GET", re: /\/configurations\/3(\?|$)/, reply: () => (written ? { status: 500, body: { errors: [{ title: "Server hiccup", detail: LEAK }] } } : { body: srcBare() }) };
    const post = routes[3];
    routes[3] = { ...post, reply: (n) => { written = true; return post.reply(n); } };
    install(routes);
    const r = await confirmed(await connect());
    expect(isErr(r)).toBe(true);
    const t = text(r);
    expect(t).toContain('link to Password 8 not found on the source after the write (show: HTTP 500 "Server hiccup")');
    expect(t).not.toContain(LEAK);
    expect(t).not.toContain("UNVERIFIED");
  });

  it("leaves the not-found message unchanged when both reads succeed", async () => {
    const routes = withShow(() => ({ body: srcBare() }));
    routes.push({ method: "GET", re: /\/configurations\/3\/relationships\/related_items/, reply: () => ({ body: { data: [readLink("l1", "Document", 4)] } }) });
    install(routes);
    const r = await confirmed(await connect());
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("link to Password 8 not found on the source after the write");
    expect(text(r)).not.toContain("not found on the source after the write (");
  });
});
