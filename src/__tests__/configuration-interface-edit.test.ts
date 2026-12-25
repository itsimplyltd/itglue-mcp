/**
 * update_configuration_interface, delete_configuration_interface and the RMM sync helper
 * (all IDs, names, addresses are made up; RFC 5737 IPs, documentation MACs).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../mcp-server.js";
import { hasRmmSignal, interfaceSyncRefusal } from "../interface-rmm-guard.js";
import { detectConfigSync, type SyncBlock } from "../configuration-sync.js";
import { describeClientRejection } from "../configuration-interface-edit.js";
import type { RawDoc } from "../flexible-asset-update.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { unwrapUntrusted } from "./unwrap.js";

async function connect(): Promise<Client> {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "config-interface-edit-test", version: "1.0.0" });
  await client.connect(c);
  return client;
}

const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-02T00:00:00.000Z";
const text = (r: unknown) => unwrapUntrusted((r as { content: Array<{ text: string }> }).content[0].text);
const isErr = (r: unknown) => (r as { isError?: boolean }).isError === true;
const parse = (r: unknown) => JSON.parse(text(r)) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Call { method: string; url: string; body?: any } // eslint-disable-line @typescript-eslint/no-explicit-any
const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");

const IFACE = (id: string, a: Record<string, unknown> = {}) => ({
  id, type: "configuration-interfaces",
  attributes: { name: `eth${id}`, "ip-address": `192.0.2.${id}`, "mac-address": `00:00:5e:00:53:0${id}`, primary: false, notes: "", "updated-at": T0, ...a },
});

const RMM_REL = { "adapters-resources": { data: [{ id: "9", type: "adapters-resources" }] }, "rmm-records": { data: [{ id: "8", type: "rmm-records" }] } };
const PSA_REL = { "adapters-resources": { data: [{ id: "9", type: "adapters-resources" }] }, "rmm-records": { data: [] }, "rmm-adapters-resources": { data: [] } };
const NONE_REL = { "adapters-resources": { data: [] }, "rmm-records": { data: [] } };

interface World {
  cfgAttrs?: Record<string, unknown>;
  rel?: Record<string, unknown> | null; // null = no relationships (unknown sync)
  included?: unknown[];
  cfgStatus?: number;
  interfaces?: ReturnType<typeof IFACE>[];
  patchStatus?: number;
  patchBody?: unknown;
  deleteStatus?: number;
  /** the interface still exists after delete */
  stickyDelete?: boolean;
  afterPatch?: Record<string, unknown>;
  listFailsAfterDelete?: boolean;
  /** reject the full include (400), and optionally any include */
  rejectFullInclude?: boolean;
  rejectAnyInclude?: boolean;
}

function install(w: World = {}): Call[] {
  const calls: Call[] = [];
  let list = (w.interfaces ?? [IFACE("1", { primary: true }), IFACE("2")]).map((i) => JSON.parse(JSON.stringify(i)) as ReturnType<typeof IFACE>);
  let deleted = false;
  mockFetch.mockImplementation((url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const u = decodeURIComponent(String(url));
    calls.push({ method, url: u, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const reply = (b: unknown, status = 200) =>
      Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(b), text: () => Promise.resolve(JSON.stringify(b)) });
    if (method === "GET" && /\/configurations\/3(\?|$)/.test(u)) {
      if (w.cfgStatus) return reply({ errors: [{ title: "nope" }] }, w.cfgStatus);
      if (u.includes("include=") && (w.rejectAnyInclude || (w.rejectFullInclude && u.includes("rmm_records")))) return reply({ errors: [{ title: "bad include" }] }, 400);
      const doc: RawDoc = {
        data: {
          id: "3", type: "configurations",
          attributes: { name: "test-switch-01", archived: false, "organization-name": "Test Org", ...(w.cfgAttrs ?? {}) },
          ...(w.rel === null ? {} : { relationships: (w.rel ?? NONE_REL) as never }),
        },
        included: w.included as never,
      };
      return reply(doc);
    }
    if (method === "GET" && /\/configuration_interfaces\/(\d+)$/.test(u)) {
      const id = /interfaces\/(\d+)$/.exec(u)![1];
      const r = list.find((i) => i.id === id);
      return r && !deleted ? reply({ data: r }) : r ? reply({ data: r }) : reply({ errors: [{ title: "Not Found" }] }, 404);
    }
    if (method === "GET" && /\/configurations\/3\/relationships\/configuration_interfaces(\?|$)/.test(u)) {
      if (deleted && w.listFailsAfterDelete) return reply({ errors: [] }, 500);
      return reply({ data: list });
    }
    if (method === "PATCH" && /\/configuration_interfaces\/1$/.test(u)) {
      if (w.patchStatus) return reply(w.patchBody ?? { errors: [{ title: "Unprocessable", detail: "x".repeat(500) }, { title: "t2" }, { title: "t3" }, { title: "t4" }] }, w.patchStatus);
      const attrs = (init?.body ? JSON.parse(String(init.body)).data.attributes : {}) as Record<string, unknown>;
      list = list.map((i) => {
        if (i.id !== "1") return i;
        const next = { ...i.attributes, "updated-at": T1 } as Record<string, unknown>;
        for (const [k, v] of Object.entries(attrs)) next[k.replace(/_/g, "-")] = v;
        return { ...i, attributes: { ...next, ...(w.afterPatch ?? {}) } } as typeof i;
      });
      return reply({ data: list[0] });
    }
    if (method === "DELETE" && /\/configuration_interfaces\/1$/.test(u)) {
      if (w.deleteStatus) return reply({ errors: [{ title: "Forbidden", detail: "d".repeat(300) }] }, w.deleteStatus);
      deleted = true;
      if (!w.stickyDelete) list = list.filter((i) => i.id !== "1");
      return reply(null, 204);
    }
    return reply({ errors: [{ detail: `no route ${method} ${u}` }] }, 500);
  });
  return calls;
}

beforeEach(() => { mockFetch.mockReset(); vi.stubEnv("ITGLUE_CONFIG_WRITE_ENABLED", "true"); });
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

const call = async (c: Client, name: string, args: Record<string, unknown>) => c.callTool({ name, arguments: args });
const UPD = { configuration_id: 3, interface_id: 1, ip_address: "192.0.2.50", mac_address: "00-00-5e-00-53-50" };
const DEL = { configuration_id: 3, interface_id: 1 };

// ----------------------------------------------------------- RMM helper ---

const sync = (rel: Record<string, unknown>, included: unknown[] = [], attrs: Record<string, unknown> = {}): SyncBlock =>
  detectConfigSync({ data: { id: "3", type: "configurations", attributes: { name: "x", ...attrs }, relationships: rel as never }, included: included as never }, "adapters_resources,rmm_records,rmm_adapters_resources");

describe("interface RMM guard", () => {
  it("unsynced is allowed", () => expect(interfaceSyncRefusal(sync(NONE_REL), "will not edit")).toBeNull());
  it("Autotask-only is allowed", () => {
    const s = sync(PSA_REL, [{ id: "9", type: "adapters-resources", attributes: { "integration-type": "autotask" } }]);
    expect(s.synced).toBe(true);
    expect(hasRmmSignal(s)).toBe(false);
    expect(interfaceSyncRefusal(s, "will not edit")).toBeNull();
  });
  it("rmm-records > 0 is refused", () => {
    const m = interfaceSyncRefusal(sync(RMM_REL), "will not edit");
    expect(m).toContain("managed by the RMM");
  });
  it("rmm-adapters-resources > 0 is refused", () => {
    expect(interfaceSyncRefusal(sync({ ...PSA_REL, "rmm-adapters-resources": { data: [{ id: "5", type: "rmm-adapters-resources" }] } }), "will not edit")).toContain("RMM");
  });
  it("an included RMM resource alone is refused", () => {
    expect(hasRmmSignal(sync(NONE_REL, [{ id: "5", type: "rmm-records", attributes: {} }]))).toBe(true);
  });
  it("an RMM attribute alone is refused", () => {
    expect(hasRmmSignal(sync(NONE_REL, [], { "rmm-integration": "datto" }))).toBe(true);
  });
  it("a falsey RMM attribute is not a signal", () => {
    expect(hasRmmSignal(sync(NONE_REL, [], { "rmm-integration": null }))).toBe(false);
  });
  it("an RMM-named source is refused", () => {
    const s: SyncBlock = { synced: true, sources: ["Datto RMM"], signals: {} };
    expect(interfaceSyncRefusal(s, "will not edit")).toContain("RMM");
  });
  it("unknown is refused with the could-not-determine message", () => {
    const m = interfaceSyncRefusal({ synced: "unknown", sources: [], signals: {} }, "will not edit");
    expect(m).toContain("could not determine");
    expect(m).toContain("Nothing was written");
  });
});

describe("describeClientRejection", () => {
  it("bounds to 3 strings of 200 chars and omits the rest of the body", () => {
    const body = JSON.stringify({ errors: [{ title: "a", detail: "z".repeat(300) }, { title: "c" }], secret: "LEAK" });
    const s = describeClientRejection(new Error(`IT Glue API error (422): ${body}`), "change")!;
    expect(s).toContain("HTTP 422");
    expect(s).not.toContain("LEAK");
    expect(s).toContain("z".repeat(200) + "...");
    expect(s).not.toContain("z".repeat(201));
    expect(s.split("; ")).toHaveLength(3);
    expect(s).not.toMatch(/nothing (changed|was written)/i);
  });
  it("returns null for non-4xx", () => expect(describeClientRejection(new Error("IT Glue API error (500): x"), "change")).toBeNull());
});

// --------------------------------------------------------------- update ---

describe("update_configuration_interface", () => {
  it("is listed, gated by the kill switch and requires ids", async () => {
    const c = await connect();
    const t = (await c.listTools()).tools.find((x) => x.name === "update_configuration_interface")!;
    expect(t.inputSchema.required).toEqual(["configuration_id", "interface_id"]);
    expect(Object.keys(t.inputSchema.properties!)).toEqual(expect.arrayContaining(["configuration_id", "interface_id", "name", "ip_address", "mac_address", "primary", "notes", "confirm", "expected_updated_at"]));
    vi.stubEnv("ITGLUE_CONFIG_WRITE_ENABLED", "");
    const calls = install();
    expect(isErr(await call(c, "update_configuration_interface", UPD))).toBe(true);
    expect(calls).toEqual([]);
  });

  it.each([
    ["bad configuration id", { ...UPD, configuration_id: "x" }],
    ["bad interface id", { ...UPD, interface_id: 0 }],
    ["bad ip", { ...UPD, ip_address: "300.1.1.1" }],
    ["bad mac", { ...UPD, mac_address: "zz" }],
    ["non-boolean primary", { ...UPD, primary: "yes" }],
    ["empty name", { ...UPD, name: " " }],
    ["unknown field", { ...UPD, port: "1" }],
    ["no fields", { configuration_id: 3, interface_id: 1 }],
  ])("validation: %s", async (_n, args) => {
    const calls = install();
    expect(isErr(await call(await connect(), "update_configuration_interface", args))).toBe(true);
    expect(calls).toEqual([]);
  });

  it("refuses an interface that is not on that configuration", async () => {
    const calls = install();
    const r = await call(await connect(), "update_configuration_interface", { ...UPD, interface_id: 99 });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("does not belong");
    expect(writes(calls)).toEqual([]);
  });

  it.each([
    ["restricted", { cfgAttrs: { restricted: true } }, "restricted"],
    ["archived", { cfgAttrs: { archived: true } }, "archived"],
    ["RMM-synced", { rel: RMM_REL }, "RMM"],
    ["unknown sync", { rel: null }, "could not determine"],
    ["unreadable configuration", { cfgStatus: 500 }, "could not be read"],
  ] as Array<[string, World, string]>)("refuses %s", async (_n, w, msg) => {
    const calls = install(w);
    const c = await connect();
    for (const extra of [{}, { confirm: true, expected_updated_at: T0 }]) {
      const r = await call(c, "update_configuration_interface", { ...UPD, ...extra });
      expect(isErr(r)).toBe(true);
      expect(text(r)).toContain(msg);
    }
    expect(writes(calls)).toEqual([]);
  });

  it.each([
    ["unsynced", { rel: NONE_REL }],
    ["Autotask-only", { rel: PSA_REL, included: [{ id: "9", type: "adapters-resources", attributes: { "integration-type": "autotask" } }] }],
  ] as Array<[string, World]>)("allows %s", async (_n, w) => {
    install(w);
    const r = await call(await connect(), "update_configuration_interface", UPD);
    expect(isErr(r)).toBe(false);
    expect(parse(r)["preview"]).toBe(true);
  });

  it("preview writes nothing, shows changed fields only and returns updated_at", async () => {
    const calls = install();
    const out = parse(await call(await connect(), "update_configuration_interface", { ...UPD, name: "eth1" }));
    expect(writes(calls)).toEqual([]);
    expect(out["updated_at"]).toBe(T0);
    const fields = (out["changes"] as Array<{ field: string }>).map((c) => c.field);
    expect(fields).toEqual(["ip_address", "mac_address"]); // name unchanged, so not shown
  });

  it("warns about a duplicate IP, duplicate MAC and a second primary", async () => {
    install();
    const out = parse(await call(await connect(), "update_configuration_interface", { configuration_id: 3, interface_id: 1, ip_address: "192.0.2.2", mac_address: "00:00:5E:00:53:02", primary: true }));
    // interface 1 is already primary, so primary is a no-op; only the ip and mac warnings fire.
    const w = (out["warnings"] as string[]).join(" ");
    expect(w).toContain("ip_address 192.0.2.2");
    expect(w).toContain("mac_address 00:00:5E:00:53:02");
    install({ interfaces: [IFACE("1"), IFACE("2", { primary: true })] });
    const out2 = parse(await call(await connect(), "update_configuration_interface", { configuration_id: 3, interface_id: 1, primary: true }));
    expect((out2["warnings"] as string[]).join(" ")).toContain("already primary");
  });

  it("confirm requires expected_updated_at and refuses a stale one", async () => {
    const calls = install();
    const c = await connect();
    expect(isErr(await call(c, "update_configuration_interface", { ...UPD, confirm: true }))).toBe(true);
    const r = await call(c, "update_configuration_interface", { ...UPD, confirm: true, expected_updated_at: "2025-12-31T00:00:00.000Z" });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("not the expected");
    expect(writes(calls)).toEqual([]);
  });

  it("patches normalised attributes to the nested path, then verifies", async () => {
    const calls = install();
    const c = await connect();
    const preview = parse(await call(c, "update_configuration_interface", UPD));
    const r = await call(c, "update_configuration_interface", { ...UPD, confirm: true, expected_updated_at: preview["updated_at"] });
    expect(isErr(r)).toBe(false);
    expect(parse(r)["verification"].verified).toBe(true);
    const w = writes(calls);
    expect(w).toHaveLength(1);
    expect(w[0].url).toMatch(/\/configurations\/3\/relationships\/configuration_interfaces\/1$/);
    expect(w[0].body).toEqual({ data: { type: "configuration_interfaces", attributes: { ip_address: "192.0.2.50", mac_address: "00:00:5E:00:53:50" } } });
  });

  it("verification compares MACs normalised (lowercase read-back is fine) and reports a real mismatch", async () => {
    install({ afterPatch: { "mac-address": "00:00:5e:00:53:50" } });
    const c = await connect();
    const p = parse(await call(c, "update_configuration_interface", UPD));
    expect(parse(await call(c, "update_configuration_interface", { ...UPD, confirm: true, expected_updated_at: p["updated_at"] }))["verification"].verified).toBe(true);
    install({ afterPatch: { "ip-address": "192.0.2.99" } });
    const c2 = await connect();
    const p2 = parse(await call(c2, "update_configuration_interface", UPD));
    const r = await call(c2, "update_configuration_interface", { ...UPD, confirm: true, expected_updated_at: p2["updated_at"] });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("VERIFICATION FAILED");
  });

  it("surfaces a 4xx with at most 3 bounded strings, no body leak, and says nothing changed", async () => {
    install({ patchStatus: 422, patchBody: { errors: [{ title: "Bad", detail: "y".repeat(500) }, { title: "t2" }, { title: "t3" }], debug: "LEAK-ME" } });
    const c = await connect();
    const p = parse(await call(c, "update_configuration_interface", UPD));
    const r = await call(c, "update_configuration_interface", { ...UPD, confirm: true, expected_updated_at: p["updated_at"] });
    expect(isErr(r)).toBe(true);
    const t = text(r);
    expect(t).not.toContain("LEAK-ME");
    expect(t).not.toContain("y".repeat(201));
    expect(t).toContain("HTTP 422");
    expect(t).toContain("is unchanged, so nothing was written");
  });
});

// --------------------------------------------------------------- delete ---

describe("update_configuration_interface: record name in the result", () => {
  it("reports the new name after a rename", async () => {
    install();
    const c = await connect();
    const args = { configuration_id: 3, interface_id: 1, name: "renamed" };
    const p = parse(await call(c, "update_configuration_interface", args));
    expect(p["record"]).toBe("eth1");
    const r = parse(await call(c, "update_configuration_interface", { ...args, confirm: true, expected_updated_at: p["updated_at"] }));
    expect(r["verification"].verified).toBe(true);
    expect(r["record"]).toBe("renamed");
    expect(r["_card"].recordName).toBe("renamed");
  });
});

describe("delete_configuration_interface", () => {
  it("is listed with the documented arguments and marked destructive", async () => {
    const t = (await (await connect()).listTools()).tools.find((x) => x.name === "delete_configuration_interface")!;
    expect(t.inputSchema.required).toEqual(["configuration_id", "interface_id"]);
    expect(Object.keys(t.inputSchema.properties!)).toEqual(["configuration_id", "interface_id", "confirm", "preview_token"]);
    expect(t.annotations?.destructiveHint).toBe(true);
  });

  it("is gated by the kill switch and validates ids", async () => {
    const calls = install();
    const c = await connect();
    expect(isErr(await call(c, "delete_configuration_interface", { ...DEL, interface_id: "abc" }))).toBe(true);
    expect(isErr(await call(c, "delete_configuration_interface", { ...DEL, extra: 1 }))).toBe(true);
    vi.stubEnv("ITGLUE_CONFIG_WRITE_ENABLED", "false");
    expect(isErr(await call(c, "delete_configuration_interface", DEL))).toBe(true);
    expect(calls).toEqual([]);
  });

  it("refuses an interface not on that configuration", async () => {
    const calls = install();
    const r = await call(await connect(), "delete_configuration_interface", { ...DEL, interface_id: 99 });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("does not belong");
    expect(writes(calls)).toEqual([]);
  });

  it.each([
    ["restricted", { cfgAttrs: { restricted: true } }, "restricted"],
    ["archived", { cfgAttrs: { archived: true } }, "archived"],
    ["RMM-synced", { rel: RMM_REL }, "RMM"],
    ["unknown sync", { rel: null }, "could not determine"],
  ] as Array<[string, World, string]>)("refuses %s, preview and confirm", async (_n, w, msg) => {
    const calls = install(w);
    const c = await connect();
    for (const extra of [{}, { confirm: true, preview_token: "1.".padEnd(66, "a") }]) {
      const r = await call(c, "delete_configuration_interface", { ...DEL, ...extra });
      expect(isErr(r)).toBe(true);
      expect(text(r)).toContain(msg);
    }
    expect(writes(calls)).toEqual([]);
  });

  it("allows unsynced and Autotask-only", async () => {
    for (const w of [{ rel: NONE_REL }, { rel: PSA_REL, included: [{ id: "9", type: "adapters-resources", attributes: { "integration-type": "autotask" } }] }] as World[]) {
      install(w);
      expect(parse(await call(await connect(), "delete_configuration_interface", DEL))["preview"]).toBe(true);
    }
  });

  it("preview writes nothing, lists every value, says there is no undo and warns about the primary", async () => {
    const calls = install({ interfaces: [IFACE("1", { primary: true, notes: "uplink" }), IFACE("2")] });
    const out = parse(await call(await connect(), "delete_configuration_interface", DEL));
    expect(writes(calls)).toEqual([]);
    expect(typeof out["preview_token"]).toBe("string");
    const lost = out["will_be_lost"] as Array<{ field: string; before: unknown }>;
    expect(lost.map((l) => l.field)).toEqual(["name", "ip_address", "mac_address", "primary", "notes"]);
    const w = (out["warnings"] as string[]).join(" ");
    expect(w).toContain("no undo");
    expect(w).toContain("primary interface");
  });

  it("refuses confirm without a token, with a garbled token, and with a token for other ids", async () => {
    const calls = install({ interfaces: [IFACE("1"), IFACE("2")] });
    const c = await connect();
    expect(isErr(await call(c, "delete_configuration_interface", { ...DEL, confirm: true }))).toBe(true);
    expect(isErr(await call(c, "delete_configuration_interface", { ...DEL, confirm: true, preview_token: "nope" }))).toBe(true);
    const p = parse(await call(c, "delete_configuration_interface", { ...DEL, interface_id: 2 }));
    // token for interface 2, replayed against interface 1
    expect(isErr(await call(c, "delete_configuration_interface", { ...DEL, confirm: true, preview_token: p["preview_token"] }))).toBe(true);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses when the interface changed since the preview (token bound to updated_at)", async () => {
    const list1 = [IFACE("1"), IFACE("2")];
    install({ interfaces: list1 });
    const c = await connect();
    const p = parse(await call(c, "delete_configuration_interface", DEL));
    const calls = install({ interfaces: [IFACE("1", { "updated-at": T1 }), IFACE("2")] });
    const r = await call(c, "delete_configuration_interface", { ...DEL, confirm: true, preview_token: p["preview_token"] });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("does not match");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an expired token", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T00:00:00Z"));
    const calls = install();
    const c = await connect();
    const p = parse(await call(c, "delete_configuration_interface", DEL));
    vi.setSystemTime(new Date("2026-06-01T00:10:05Z"));
    const r = await call(c, "delete_configuration_interface", { ...DEL, confirm: true, preview_token: p["preview_token"] });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("expired");
    expect(writes(calls)).toEqual([]);
  });

  it("deletes with a valid token, re-lists to verify it is gone, and a repeat sends no second DELETE", async () => {
    const calls = install();
    const c = await connect();
    const p = parse(await call(c, "delete_configuration_interface", DEL));
    const args = { ...DEL, confirm: true, preview_token: p["preview_token"] };
    const r = await call(c, "delete_configuration_interface", args);
    expect(isErr(r)).toBe(false);
    expect(parse(r)["verification"].verified).toBe(true);
    const w = writes(calls);
    expect(w).toHaveLength(1);
    expect(w[0].method).toBe("DELETE");
    expect(w[0].url).toMatch(/\/configurations\/3\/relationships\/configuration_interfaces\/1$/);
    const again = await call(c, "delete_configuration_interface", args);
    expect(isErr(again)).toBe(true);
    expect(writes(calls)).toHaveLength(1);
  });

  it("refuses a token that was already used, even while the interface still exists", async () => {
    // stickyDelete keeps the interface listed and unchanged, so the ownership check and the
    // token's HMAC both still pass: only the single-use check can refuse the repeat.
    const calls = install({ stickyDelete: true });
    const c = await connect();
    const p = parse(await call(c, "delete_configuration_interface", DEL));
    const args = { ...DEL, confirm: true, preview_token: p["preview_token"] };
    await call(c, "delete_configuration_interface", args);
    expect(writes(calls)).toHaveLength(1);
    const again = await call(c, "delete_configuration_interface", args);
    expect(isErr(again)).toBe(true);
    expect(text(again)).toContain("already been used to delete an interface");
    expect(writes(calls)).toHaveLength(1);
  });

  it("reports failure when the interface is still listed after the delete", async () => {
    install({ stickyDelete: true });
    const c = await connect();
    const p = parse(await call(c, "delete_configuration_interface", DEL));
    const r = await call(c, "delete_configuration_interface", { ...DEL, confirm: true, preview_token: p["preview_token"] });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("still exists");
  });

  it("surfaces a 4xx bounded, without the body, saying nothing changed", async () => {
    install({ deleteStatus: 403 });
    const c = await connect();
    const p = parse(await call(c, "delete_configuration_interface", DEL));
    const r = await call(c, "delete_configuration_interface", { ...DEL, confirm: true, preview_token: p["preview_token"] });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("HTTP 403");
    expect(text(r)).toContain("still there, so nothing was deleted");
    expect(text(r)).not.toContain("d".repeat(201));
  });
});

// ------------------------------------- include / count confirmation rule ---

const PSA_NO_RMM_KEYS = { "adapters-resources": { data: [{ id: "9", type: "adapters-resources" }] } };
const PSA_ONE_RMM = { ...PSA_REL, "rmm-records": { data: [{ id: "8", type: "rmm-records" }] } };
const AT_INCLUDED = [{ id: "9", type: "adapters-resources", attributes: { "integration-type": "autotask" } }];

describe("synced=true is allowed only with the full include and both RMM counts at 0", () => {
  const FULL = "adapters_resources,rmm_records,rmm_adapters_resources";
  const mk = (includeUsed: string | null, rel: Record<string, unknown>) =>
    detectConfigSync({ data: { id: "3", type: "configurations", attributes: { name: "x" }, relationships: rel as never }, included: AT_INCLUDED as never }, includeUsed);

  it("full include, both counts 0, no signal: allowed", () => {
    expect(interfaceSyncRefusal(mk(FULL, PSA_REL), "will not edit")).toBeNull();
  });
  it.each([
    ["fallback include adapters_resources", "adapters_resources", PSA_REL],
    ["no include at all", null, PSA_REL],
    ["counts missing under the full include", FULL, PSA_NO_RMM_KEYS],
    ["rmm-records count of 1", FULL, PSA_ONE_RMM],
  ] as Array<[string, string | null, Record<string, unknown>]>)("helper refuses: %s", (_n, inc, rel) => {
    const s = mk(inc, rel);
    expect(s.synced).toBe(true);
    expect(interfaceSyncRefusal(s, "will not edit")).not.toBeNull();
  });
  it("the unconfirmed message says nothing was written", () => {
    const m = interfaceSyncRefusal(mk("adapters_resources", PSA_REL), "will not edit")!;
    expect(m).toContain("could not confirm");
    expect(m).toContain("Nothing was written");
  });

  const cases = [
    ["fallback include", { rel: PSA_REL, included: AT_INCLUDED, rejectFullInclude: true }],
    ["no include at all", { rel: PSA_REL, included: AT_INCLUDED, rejectAnyInclude: true }],
    ["counts missing", { rel: PSA_NO_RMM_KEYS, included: AT_INCLUDED }],
    ["rmm count of 1", { rel: PSA_ONE_RMM, included: AT_INCLUDED }],
  ] as Array<[string, World]>;

  it.each(cases)("update refuses: %s", async (_n, w) => {
    const calls = install(w);
    const c = await connect();
    for (const extra of [{}, { confirm: true, expected_updated_at: T0 }]) {
      expect(isErr(await call(c, "update_configuration_interface", { ...UPD, ...extra }))).toBe(true);
    }
    expect(writes(calls)).toEqual([]);
  });
  it.each(cases)("delete refuses: %s", async (_n, w) => {
    const calls = install(w);
    const c = await connect();
    expect(isErr(await call(c, "delete_configuration_interface", DEL))).toBe(true);
    expect(isErr(await call(c, "delete_configuration_interface", { ...DEL, confirm: true, preview_token: "1.".padEnd(66, "a") }))).toBe(true);
    expect(writes(calls)).toEqual([]);
  });
  it("update and delete allow the full include with both counts at 0 and no signal", async () => {
    install({ rel: PSA_REL, included: AT_INCLUDED });
    const c = await connect();
    expect(parse(await call(c, "update_configuration_interface", UPD))["preview"]).toBe(true);
    expect(parse(await call(c, "delete_configuration_interface", DEL))["preview"]).toBe(true);
  });
});
