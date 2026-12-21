/**
 * create_configuration_interface (all IDs, names, addresses are made up; RFC 5737 IPs).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../mcp-server.js";
import { normaliseMac } from "../configuration-interfaces.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { unwrapUntrusted } from "./unwrap.js";

async function connect(): Promise<Client> {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "config-interface-test", version: "1.0.0" });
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

const rec = (id: string, type: string, attributes: Record<string, unknown>) => ({ data: { id, type, attributes } });
const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");
const text = (r: unknown) => unwrapUntrusted((r as { content: Array<{ text: string }> }).content[0].text);
const isErr = (r: unknown) => (r as { isError?: boolean }).isError === true;
const parse = (r: unknown) => JSON.parse(text(r)) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

beforeEach(() => { mockFetch.mockReset(); vi.stubEnv("ITGLUE_CONFIG_WRITE_ENABLED", "true"); });
afterEach(() => { vi.unstubAllEnvs(); });

const ARGS = { configuration_id: 3, name: "LAN1", ip_address: "192.0.2.10", mac_address: "00-00-5e-00-53-01", primary: true, notes: "uplink" };
const CFG_ATTRS = { name: "test-switch-01", "organization-id": 1, "organization-name": "Test Org", archived: false };
const NEW_ATTRS = { name: "LAN1", "ip-address": "192.0.2.10", "mac-address": "00:00:5E:00:53:01", primary: true, notes: "uplink" };

function routes(o: { cfg?: Record<string, unknown>; cfgStatus?: number; existing?: unknown[]; listStatus?: number; after?: Record<string, unknown>; postStatus?: number } = {}): Route[] {
  return [
    { method: "GET", re: /\/configurations\/3$/, reply: () => ({ status: o.cfgStatus ?? 200, body: rec("3", "configurations", { ...CFG_ATTRS, ...(o.cfg ?? {}) }) }) },
    { method: "GET", re: /\/configurations\/3\/relationships\/configuration_interfaces\/77$/, reply: () => ({ body: rec("77", "configuration-interfaces", o.after ?? NEW_ATTRS) }) },
    { method: "GET", re: /\/configurations\/3\/relationships\/configuration_interfaces(\?|$)/, reply: () => ({ status: o.listStatus ?? 200, body: { data: o.existing ?? [] } }) },
    { method: "POST", re: /\/configurations\/3\/relationships\/configuration_interfaces$/, reply: () => ({ status: o.postStatus ?? 201, body: rec("77", "configuration-interfaces", NEW_ATTRS) }) },
  ];
}
const iface = (id: string, a: Record<string, unknown>) => ({ id, type: "configuration-interfaces", attributes: a });

describe("normaliseMac", () => {
  it.each([
    ["00:00:5e:00:53:01", "00:00:5E:00:53:01"],
    ["00-00-5E-00-53-01", "00:00:5E:00:53:01"],
    ["00005e005301", "00:00:5E:00:53:01"],
    ["0000.5e00.5301", "00:00:5E:00:53:01"],
  ])("%s", (i, o) => expect(normaliseMac(i)).toBe(o));
  it.each(["", "00:00:5E:00:53", "zz:00:5E:00:53:01", "00:00:5E:00:53:01:02", 5])("rejects %s", (i) => expect(normaliseMac(i)).toBeNull());
});

describe("create_configuration_interface", () => {
  it("is advertised as a non-destructive write with the card and no port field", async () => {
    const { tools } = await (await connect()).listTools();
    const t = tools.find((x) => x.name === "create_configuration_interface");
    expect(t?.annotations?.readOnlyHint).toBe(false);
    expect(t?.annotations?.destructiveHint).toBe(false);
    expect(Object.keys((t?.inputSchema.properties ?? {}) as object)).toEqual(expect.arrayContaining(["configuration_id", "name", "ip_address", "mac_address", "primary", "notes", "confirm", "preview_token"]));
    expect(Object.keys((t?.inputSchema.properties ?? {}) as object)).not.toContain("port");
    expect((t as { _meta?: unknown })?._meta).toBeDefined();
  });

  it("is refused when the kill switch is off", async () => {
    vi.stubEnv("ITGLUE_CONFIG_WRITE_ENABLED", "");
    const calls = install(routes());
    const r = await (await connect()).callTool({ name: "create_configuration_interface", arguments: ARGS });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("ITGLUE_CONFIG_WRITE_ENABLED");
    expect(calls).toEqual([]);
  });

  it("previews with a token, the configuration and organisation names, and writes nothing", async () => {
    const calls = install(routes());
    const out = parse(await (await connect()).callTool({ name: "create_configuration_interface", arguments: ARGS }));
    expect(out["preview"]).toBe(true);
    expect(typeof out["preview_token"]).toBe("string");
    const after = (out["changes"] as Array<{ label: string; after: unknown }>).map((c) => String(c.after)).join("|");
    expect(after).toContain("test-switch-01");
    expect(after).toContain("Test Org");
    expect(after).toContain("00:00:5E:00:53:01");
    expect(writes(calls)).toEqual([]);
  });

  it.each([
    ["no configuration_id", { name: "x" }],
    ["bad configuration_id", { configuration_id: "abc", name: "x" }],
    ["nothing to create", { configuration_id: 3, notes: "n" }],
    ["bad ip", { configuration_id: 3, ip_address: "192.0.2.999" }],
    ["ip with prefix", { configuration_id: 3, ip_address: "192.0.2.10/24" }],
    ["bad mac", { configuration_id: 3, mac_address: "00:00:5E:00:53" }],
    ["non-boolean primary", { configuration_id: 3, name: "x", primary: "yes" }],
    ["blank name", { configuration_id: 3, name: "  " }],
    ["unknown key", { configuration_id: 3, name: "x", port: "Gi0/1" }],
    ["restricted key", { configuration_id: 3, name: "x", restricted: true }],
  ])("refuses %s before any request", async (_n, args) => {
    const calls = install(routes());
    const r = await (await connect()).callTool({ name: "create_configuration_interface", arguments: args });
    expect(isErr(r)).toBe(true);
    expect(calls).toEqual([]);
  });

  it("accepts an IPv6 address", async () => {
    install(routes());
    const out = parse(await (await connect()).callTool({ name: "create_configuration_interface", arguments: { configuration_id: 3, ip_address: "2001:db8::1" } }));
    expect(out["preview"]).toBe(true);
  });

  it("refuses a restricted configuration", async () => {
    const calls = install(routes({ cfg: { restricted: true } }));
    const r = await (await connect()).callTool({ name: "create_configuration_interface", arguments: ARGS });
    expect(isErr(r)).toBe(true);
    expect(text(r).toLowerCase()).toContain("restricted");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an archived configuration", async () => {
    const calls = install(routes({ cfg: { archived: true } }));
    const r = await (await connect()).callTool({ name: "create_configuration_interface", arguments: ARGS });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("archived");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an unreadable configuration", async () => {
    const calls = install(routes({ cfgStatus: 404 }));
    const r = await (await connect()).callTool({ name: "create_configuration_interface", arguments: ARGS });
    expect(isErr(r)).toBe(true);
    expect(writes(calls)).toEqual([]);
  });

  it("warns about a duplicate ip, a duplicate mac (any notation) and another primary interface", async () => {
    install(routes({ existing: [iface("5", { "ip-address": "192.0.2.10", "mac-address": "00005E005301", primary: true })] }));
    const out = parse(await (await connect()).callTool({ name: "create_configuration_interface", arguments: ARGS }));
    const w = (out["warnings"] as string[]).join(" ");
    expect(w).toContain("ip_address 192.0.2.10 already exists");
    expect(w).toContain("mac_address 00:00:5E:00:53:01 already exists");
    expect(w).toContain("already primary");
  });

  it("does not warn when nothing clashes, and warns (not fails) when the list cannot be read", async () => {
    install(routes({ existing: [iface("5", { "ip-address": "192.0.2.99", "mac-address": "00:00:5E:00:53:99", primary: false })] }));
    expect((parse(await (await connect()).callTool({ name: "create_configuration_interface", arguments: ARGS }))["warnings"] as string[])).toEqual([]);
    mockFetch.mockReset();
    install(routes({ listStatus: 500 }));
    const out = parse(await (await connect()).callTool({ name: "create_configuration_interface", arguments: ARGS }));
    expect(out["preview"]).toBe(true);
    expect((out["warnings"] as string[]).join(" ")).toContain("could not be read");
  });

  it("refuses confirm without a token, and with a token for different arguments", async () => {
    const calls = install(routes());
    const client = await connect();
    expect(isErr(await client.callTool({ name: "create_configuration_interface", arguments: { ...ARGS, confirm: true } }))).toBe(true);
    const preview = parse(await client.callTool({ name: "create_configuration_interface", arguments: ARGS }));
    const r = await client.callTool({ name: "create_configuration_interface", arguments: { ...ARGS, ip_address: "192.0.2.11", confirm: true, preview_token: preview["preview_token"] } });
    expect(isErr(r)).toBe(true);
    expect(writes(calls)).toEqual([]);
  });

  it("creates with a token, sends normalised attributes, verifies, and the token is single-use", async () => {
    const calls = install(routes());
    const client = await connect();
    const preview = parse(await client.callTool({ name: "create_configuration_interface", arguments: ARGS }));
    const confirmArgs = { ...ARGS, confirm: true, preview_token: preview["preview_token"] };
    const r = await client.callTool({ name: "create_configuration_interface", arguments: confirmArgs });
    expect(isErr(r)).toBe(false);
    expect(parse(r)["verification"].verified).toBe(true);
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0].body).toEqual({
      data: { type: "configuration_interfaces", attributes: { name: "LAN1", ip_address: "192.0.2.10", mac_address: "00:00:5E:00:53:01", primary: true, notes: "uplink" } },
    });
    const again = await client.callTool({ name: "create_configuration_interface", arguments: confirmArgs });
    expect(isErr(again)).toBe(true);
    expect(writes(calls)).toHaveLength(1);
  });

  it("works on a synced configuration (no sync field block)", async () => {
    const calls = install(routes({ cfg: { "psa-integration": "enabled" } }));
    const client = await connect();
    const preview = parse(await client.callTool({ name: "create_configuration_interface", arguments: ARGS }));
    const r = await client.callTool({ name: "create_configuration_interface", arguments: { ...ARGS, confirm: true, preview_token: preview["preview_token"] } });
    expect(isErr(r)).toBe(false);
    expect(writes(calls)).toHaveLength(1);
  });

  it("reports a failed verification when the re-read differs", async () => {
    install(routes({ after: { ...NEW_ATTRS, "ip-address": "192.0.2.77" } }));
    const client = await connect();
    const preview = parse(await client.callTool({ name: "create_configuration_interface", arguments: ARGS }));
    const r = await client.callTool({ name: "create_configuration_interface", arguments: { ...ARGS, confirm: true, preview_token: preview["preview_token"] } });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("VERIFICATION FAILED");
    expect(text(r)).toContain("ip_address");
  });

  it("surfaces a write error without claiming success", async () => {
    install(routes({ postStatus: 422 }));
    const client = await connect();
    const preview = parse(await client.callTool({ name: "create_configuration_interface", arguments: ARGS }));
    const r = await client.callTool({ name: "create_configuration_interface", arguments: { ...ARGS, confirm: true, preview_token: preview["preview_token"] } });
    expect(isErr(r)).toBe(true);
  });
});
