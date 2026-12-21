/**
 * update_configuration and the sync detection behind it (fake JSON:API fixtures only).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../mcp-server.js";
import { detectConfigSync, isAutotaskOnlySync } from "../configuration-sync.js";
import { AUTOTASK_SYNC_EDITABLE_FIELDS, CONFIG_FIELDS, SYNCED_ALLOWED_FIELDS } from "../configuration-update.js";
import type { RawDoc } from "../flexible-asset-update.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { unwrapUntrusted } from "./unwrap.js";

const T0 = "2026-01-01T00:00:00.000Z";

// ------------------------------------------------------------- fixtures ---

function configDoc(opts: {
  attrs?: Record<string, unknown>;
  relationships?: Record<string, unknown>;
  included?: Array<{ id: string; type: string; attributes?: Record<string, unknown> }>;
}): RawDoc {
  return {
    data: {
      id: "3",
      type: "configurations",
      attributes: { name: "test-host-01", hostname: "test-host-01.example.test", notes: "old notes", "updated-at": T0, archived: false, ...(opts.attrs ?? {}) },
      relationships: (opts.relationships ?? {}) as never,
    },
    included: opts.included,
  };
}

const RMM_SYNCED = configDoc({
  relationships: { "adapters-resources": { data: [{ id: "900", type: "adapters-resources" }] }, "rmm-records": { data: [{ id: "901", type: "rmm-records" }] } },
  included: [
    { id: "900", type: "adapters-resources", attributes: { "adapter-name": "datto-rmm" } },
    { id: "901", type: "rmm-records", attributes: {} },
  ],
});
const PSA_SYNCED = configDoc({
  relationships: { "adapters-resources": { data: [{ id: "910", type: "adapters-resources" }] }, "rmm-records": { data: [] }, "rmm-adapters-resources": { data: [] } },
  included: [{ id: "910", type: "adapters-resources", attributes: { "integration-type": "autotask" } }],
});
const MANUAL = configDoc({ relationships: { "adapters-resources": { data: [] }, "rmm-records": { data: [] } } });
const INCLUDE = "adapters_resources,rmm_records,rmm_adapters_resources";

describe("detectConfigSync", () => {
  it("RMM-synced: adapters resource present -> synced, names the source", () => {
    const s = detectConfigSync(RMM_SYNCED, INCLUDE);
    expect(s.synced).toBe(true);
    expect(s.sources).toContain("datto-rmm");
    expect(s.signals["relationshipCounts"]).toMatchObject({ "adapters-resources": 1 });
    expect(s.signals["includedAdapterResources"]).toEqual(["adapters-resources", "rmm-records"]);
  });

  it("PSA-synced: adapters resource present -> synced, names the integration", () => {
    const s = detectConfigSync(PSA_SYNCED, INCLUDE);
    expect(s.synced).toBe(true);
    expect(s.sources).toEqual(["autotask"]);
  });

  it("PSA-synced via attribute flags alone (psa-integration enabled)", () => {
    const s = detectConfigSync(configDoc({ attrs: { "psa-integration": "enabled" }, relationships: { "adapters-resources": { data: [] } } }), INCLUDE);
    expect(s.synced).toBe(true);
  });

  it("manual: empty adapters-resources relationship and nothing else -> not synced", () => {
    const s = detectConfigSync(MANUAL, INCLUDE);
    expect(s).toMatchObject({ synced: false, sources: [] });
  });

  it("falsey flag attributes (psa-integration null, sync-active false) do not count as synced", () => {
    const s = detectConfigSync(configDoc({ attrs: { "psa-integration": null, "sync-active": false }, relationships: { "adapters-resources": { data: [] } } }), INCLUDE);
    expect(s.synced).toBe(false);
  });

  it("a relationship error record counts as synced", () => {
    const s = detectConfigSync(configDoc({ relationships: { "adapters-resources": { data: [] } }, included: [{ id: "1", type: "adapters-resources-errors" }] }), INCLUDE);
    expect(s.synced).toBe(true);
  });

  it.each([
    ["no document", null, INCLUDE],
    ["empty data", { data: [] } as unknown as RawDoc, INCLUDE],
    ["no attributes", { data: { id: "3", type: "configurations" } } as unknown as RawDoc, INCLUDE],
    ["adapters-resources relationship absent", configDoc({ relationships: {} }), INCLUDE],
    ["relationships absent entirely", configDoc({}), INCLUDE],
    ["include was rejected", MANUAL, null],
  ])("odd data (%s) -> unknown", (_n, doc, inc) => {
    expect(detectConfigSync(doc, inc as string | null).synced).toBe("unknown");
  });
});

// ------------------------------------------------------------- the tool ---

interface Call {
  method: string;
  url: string;
  body?: { data?: { attributes?: Record<string, unknown> } };
}

function install(doc: RawDoc, opts: { failIncludes?: boolean } = {}): { calls: Call[] } {
  const calls: Call[] = [];
  let written: Record<string, unknown> | null = null;
  mockFetch.mockImplementation((url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const u = decodeURIComponent(String(url));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url: u, body });
    const reply = (b: unknown, status = 200) =>
      Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(b), text: () => Promise.resolve(JSON.stringify(b)) });
    if (method === "PATCH" && /\/configurations\/3$/.test(u)) {
      written = body.data.attributes;
      return reply({ data: { id: "3", type: "configurations", attributes: {} } });
    }
    if (method === "GET" && /\/configurations\/3(\?|$)/.test(u)) {
      if (opts.failIncludes && u.includes("include=")) return reply({ errors: [{ detail: "bad include" }] }, 400);
      const out = JSON.parse(JSON.stringify(doc)) as RawDoc;
      if (written && !Array.isArray(out.data)) {
        for (const [k, v] of Object.entries(written)) (out.data.attributes as Record<string, unknown>)[k.replace(/_/g, "-")] = v;
        (out.data.attributes as Record<string, unknown>)["updated-at"] = "2026-01-02T00:00:00.000Z";
      }
      return reply(out);
    }
    return reply({ errors: [{ detail: `no route ${method} ${u}` }] }, 500);
  });
  return { calls };
}

async function connect(): Promise<Client> {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "update-config-test", version: "1.0.0" });
  await client.connect(c);
  return client;
}
const text = (r: unknown) => unwrapUntrusted((r as { content: Array<{ text: string }> }).content[0].text);
const isErr = (r: unknown) => (r as { isError?: boolean }).isError === true;
const writes = (c: Call[]) => c.filter((x) => x.method !== "GET");

beforeEach(() => {
  mockFetch.mockReset();
  vi.stubEnv("ITGLUE_CONFIG_WRITE_ENABLED", "true");
});
afterEach(() => vi.unstubAllEnvs());

describe("update_configuration gate", () => {
  it.each([undefined, "", "false", "0"])("is unavailable when ITGLUE_CONFIG_WRITE_ENABLED=%s", async (v) => {
    if (v === undefined) vi.stubEnv("ITGLUE_CONFIG_WRITE_ENABLED", "");
    else vi.stubEnv("ITGLUE_CONFIG_WRITE_ENABLED", v);
    const { calls } = install(MANUAL);
    const client = await connect();
    const r = await client.callTool({ name: "update_configuration", arguments: { id: 3, hostname: "x" } });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("ITGLUE_CONFIG_WRITE_ENABLED");
    expect(calls).toEqual([]);
  });
});

describe("update_configuration on a synced record", () => {
  it.each([["RMM-synced", RMM_SYNCED, "datto-rmm"]])("%s: refuses every field except notes, naming the source", async (_n, doc, source) => {
    const { calls } = install(doc);
    const client = await connect();
    const r = await client.callTool({ name: "update_configuration", arguments: { id: 3, hostname: "new-host", notes: "n" } });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain(source);
    expect(text(r)).toContain("overwritten");
    expect(text(r)).toContain("hostname");
    expect(writes(calls)).toEqual([]);
  });

  it("allows notes, previews with a sync block and writes only notes on confirm", async () => {
    const { calls } = install(RMM_SYNCED);
    const client = await connect();
    const prev = JSON.parse(text(await client.callTool({ name: "update_configuration", arguments: { id: 3, notes: "new notes" } })));
    expect(prev.preview).toBe(true);
    expect(prev.sync.synced).toBe(true);
    expect(prev.sync.sources).toContain("datto-rmm");
    expect(prev.sync.signals).toBeDefined();
    expect(prev._card.warnings.join(" ")).toContain("only notes");
    expect(prev._card.changes).toEqual([{ field: "notes", label: "notes", before: "old notes", after: "new notes" }]);
    expect(writes(calls)).toEqual([]);

    const done = await client.callTool({ name: "update_configuration", arguments: prev._card.confirmArgs });
    expect(isErr(done)).toBe(false);
    const w = writes(calls);
    expect(w).toHaveLength(1);
    expect(w[0].body).toEqual({ data: { type: "configurations", attributes: { notes: "new notes" } } });
    expect(JSON.parse(text(done)).verification.verified).toBe(true);
  });
});

const AUTOTASK_PSA_ATTR = configDoc({ attrs: { "psa-integration": "enabled" }, relationships: { "adapters-resources": { data: [] }, "rmm-records": { data: [] } } });
const AUTOTASK_ONLY_VALUES: Record<string, unknown> = {
  hostname: "new-host.example.test",
  primary_ip: "192.0.2.10",
  mac_address: "00:00:5E:00:53:01",
  default_gateway: "192.0.2.1",
  operating_system_id: 12,
  operating_system_notes: "os note",
  warranty_expires_at: "2030-01-31",
  purchased_at: "2025-02-01",
};

describe("update_configuration on an Autotask-only synced record", () => {
  it("defines exactly the eight editable fields", () => {
    expect([...AUTOTASK_SYNC_EDITABLE_FIELDS].sort()).toEqual(Object.keys(AUTOTASK_ONLY_VALUES).sort());
  });

  it.each([["adapters-resources linkage", PSA_SYNCED]])("allows each of the eight fields (%s) and writes exactly that field", async (_n, doc) => {
    for (const [field, value] of Object.entries(AUTOTASK_ONLY_VALUES)) {
      mockFetch.mockReset();
      const { calls } = install(doc);
      const client = await connect();
      const prev = JSON.parse(text(await client.callTool({ name: "update_configuration", arguments: { id: 3, [field]: value } })));
      expect(prev.preview).toBe(true);
      expect(prev._card.warnings.join(" ")).toContain("Autotask");
      const done = await client.callTool({ name: "update_configuration", arguments: prev._card.confirmArgs });
      expect(isErr(done)).toBe(false);
      const w = writes(calls);
      expect(w).toHaveLength(1);
      expect(w[0].body).toEqual({ data: { type: "configurations", attributes: { [field]: value } } });
    }
  });

  it.each([
    ["notes", { notes: "n" }],
    ["name", { name: "renamed" }],
    ["serial_number", { serial_number: "SN-FAKE-1" }],
    ["location_id", { location_id: 5 }],
    ["configuration_type_id", { configuration_type_id: 2 }],
    ["asset_tag", { asset_tag: "AT-1" }],
  ])("refuses %s, naming it and the Autotask sync", async (field, extra) => {
    const { calls } = install(PSA_SYNCED);
    const r = await (await connect()).callTool({ name: "update_configuration", arguments: { id: 3, ...extra } });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain(field);
    expect(text(r)).toContain("Autotask sync");
    expect(text(r)).toContain("Edit");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses a mixed request as a whole and writes nothing, even on confirm", async () => {
    const { calls } = install(PSA_SYNCED);
    const client = await connect();
    const args = { id: 3, hostname: "ok.example.test", notes: "n", serial_number: "S1" };
    const r = await client.callTool({ name: "update_configuration", arguments: args });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("notes, serial_number");
    expect(text(r)).not.toContain("cannot change hostname");
    const c = await client.callTool({ name: "update_configuration", arguments: { ...args, confirm: true, expected_updated_at: T0 } });
    expect(isErr(c)).toBe(true);
    expect(writes(calls)).toEqual([]);
  });

  it("psa-integration alone does not qualify (no adapter linkage): notes only", async () => {
    install(AUTOTASK_PSA_ATTR);
    const r = await (await connect()).callTool({ name: "update_configuration", arguments: { id: 3, hostname: "h" } });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("Only notes can be changed");
  });

  it("include rejected (includeUsed null) plus psa-integration enabled: notes only", async () => {
    install(configDoc({ attrs: { "psa-integration": "enabled" }, relationships: {} }), { failIncludes: true });
    const r = await (await connect()).callTool({ name: "update_configuration", arguments: { id: 3, hostname: "h" } });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("Only notes can be changed");
  });

  it("isAutotaskOnlySync: missing or null RMM counts, or no include, are not Autotask-only", () => {
    const base = {
      synced: true as const,
      sources: ["Autotask", "enabled"],
      signals: {
        includeUsed: "adapters_resources,rmm_records,rmm_adapters_resources",
        relationshipCounts: { "adapters-resources": 1, "rmm-records": 0, "rmm-adapters-resources": 0 } as Record<string, number | null>,
        includedAdapterResources: ["adapters-resources"],
        attributes: { "psa-integration": "enabled", "sync-active": true },
      },
    };
    expect(isAutotaskOnlySync(base)).toBe(true); // live-shaped record
    const withSignals = (o: Record<string, unknown>) => ({ ...base, signals: { ...base.signals, ...o } });
    expect(isAutotaskOnlySync(withSignals({ includeUsed: null }))).toBe(false);
    expect(isAutotaskOnlySync(withSignals({ includeUsed: "" }))).toBe(false);
    expect(isAutotaskOnlySync(withSignals({ relationshipCounts: { "adapters-resources": 1, "rmm-adapters-resources": 0 } }))).toBe(false);
    expect(isAutotaskOnlySync(withSignals({ relationshipCounts: { "adapters-resources": 1, "rmm-records": 0 } }))).toBe(false);
    expect(isAutotaskOnlySync(withSignals({ relationshipCounts: { "adapters-resources": 1, "rmm-records": null, "rmm-adapters-resources": 0 } }))).toBe(false);
    expect(isAutotaskOnlySync(withSignals({ relationshipCounts: { "adapters-resources": 1 } }))).toBe(false);
    expect(isAutotaskOnlySync(withSignals({ relationshipCounts: { adapters_resources: 1, rmm_records: 0, rmm_adapters_resources: 0 } }))).toBe(true);
    expect(isAutotaskOnlySync(withSignals({ relationshipCounts: { "adapters-resources": 0, "rmm-records": 0, "rmm-adapters-resources": 0 }, includedAdapterResources: [] }))).toBe(false);
  });

  it("treats a record with any Datto RMM signal as RMM-synced (notes only)", async () => {
    const both = configDoc({
      relationships: { "adapters-resources": { data: [{ id: "910", type: "adapters-resources" }] }, "rmm-records": { data: [{ id: "911", type: "rmm-records" }] } },
      included: [{ id: "910", type: "adapters-resources", attributes: { "integration-type": "autotask" } }],
    });
    const { calls } = install(both);
    const r = await (await connect()).callTool({ name: "update_configuration", arguments: { id: 3, hostname: "h" } });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("Only notes can be changed");
    expect(writes(calls)).toEqual([]);
  });

  it("treats rmm-adapters-resources linkage as an RMM signal too", async () => {
    install(configDoc({ relationships: { "adapters-resources": { data: [{ id: "910", type: "adapters-resources" }] }, "rmm-adapters-resources": { data: [{ id: "5", type: "rmm-adapters-resources" }] } } }));
    const r = await (await connect()).callTool({ name: "update_configuration", arguments: { id: 3, hostname: "h" } });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("Only notes can be changed");
  });
});

describe("update_configuration on an unknown-sync record", () => {
  it("refuses everything except notes when the include is rejected (status unknown)", async () => {
    const { calls } = install(MANUAL, { failIncludes: true });
    const client = await connect();
    const r = await client.callTool({ name: "update_configuration", arguments: { id: 3, serial_number: "SN-FAKE-1" } });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("could not be determined");
    expect(writes(calls)).toEqual([]);
    const ok = JSON.parse(text(await client.callTool({ name: "update_configuration", arguments: { id: 3, notes: "n" } })));
    expect(ok.sync.synced).toBe("unknown");
    expect(ok.preview).toBe(true);
  });

  it("refuses non-notes fields when the response lacks the adapters-resources relationship", async () => {
    install(configDoc({}));
    const client = await connect();
    const r = await client.callTool({ name: "update_configuration", arguments: { id: 3, hostname: "h" } });
    expect(isErr(r)).toBe(true);
  });
});

describe("update_configuration on a definitely-unsynced record", () => {
  it("allows the full v1 field set and writes exactly the supplied fields", async () => {
    const { calls } = install(MANUAL);
    const client = await connect();
    const args: Record<string, unknown> = {
      id: 3, name: "test-host-02", hostname: "test-host-02.example.test", primary_ip: "192.0.2.10", mac_address: "00:00:5E:00:53:01",
      default_gateway: "192.0.2.1", serial_number: "SN-FAKE-2", asset_tag: "AT-FAKE-2", position: "rack 1", installed_by: "Test Tech",
      purchased_by: "Test Buyer", notes: "n2", operating_system_notes: "os notes", warranty_expires_at: "2030-01-01", installed_at: "2026-01-01",
      purchased_at: "2025-12-01", configuration_status_id: 11, contact_id: 12, location_id: 13, manufacturer_id: 14, model_id: 15,
      operating_system_id: 16, configuration_type_id: 17,
    };
    expect(Object.keys(CONFIG_FIELDS).sort()).toEqual(Object.keys(args).filter((k) => k !== "id").sort());
    const prev = JSON.parse(text(await client.callTool({ name: "update_configuration", arguments: args })));
    expect(prev.sync.synced).toBe(false);
    expect(writes(calls)).toEqual([]);
    const r = await client.callTool({ name: "update_configuration", arguments: prev._card.confirmArgs });
    expect(isErr(r)).toBe(false);
    const w = writes(calls);
    expect(w).toHaveLength(1);
    const sent = w[0].body?.data?.attributes ?? {};
    const { id: _id, ...expected } = args;
    expect(sent).toEqual(expected);
  });

  it("preview-by-default: confirm needs expected_updated_at, a stale one is refused", async () => {
    const { calls } = install(MANUAL);
    const client = await connect();
    const a = await client.callTool({ name: "update_configuration", arguments: { id: 3, hostname: "h", confirm: true } });
    expect(isErr(a)).toBe(true);
    expect(text(a)).toContain("expected_updated_at");
    const b = await client.callTool({ name: "update_configuration", arguments: { id: 3, hostname: "h", confirm: true, expected_updated_at: "2020-01-01T00:00:00.000Z" } });
    expect(isErr(b)).toBe(true);
    expect(writes(calls)).toEqual([]);
  });

  it("never sends restricted, password, attachment or interface fields", async () => {
    const { calls } = install(MANUAL);
    const client = await connect();
    for (const field of ["restricted", "password", "passwords", "attachments", "configuration_interfaces", "archived", "rmm_id"]) {
      const r = await client.callTool({ name: "update_configuration", arguments: { id: 3, notes: "n", [field]: true, confirm: true, expected_updated_at: T0 } });
      expect(isErr(r), field).toBe(true);
      expect(text(r), field).toContain("not a field this tool can set");
    }
    expect(writes(calls)).toEqual([]);
    for (const banned of ["restricted", "password", "passwords", "attachments", "configuration_interfaces", "archived"]) {
      expect(Object.keys(CONFIG_FIELDS)).not.toContain(banned);
    }
    expect(SYNCED_ALLOWED_FIELDS).toEqual(["notes"]);
  });

  it("validates values before any read", async () => {
    const { calls } = install(MANUAL);
    const client = await connect();
    for (const bad of [{ location_id: "abc" }, { warranty_expires_at: "next week" }, { name: "  " }, { hostname: 5 }]) {
      const r = await client.callTool({ name: "update_configuration", arguments: { id: 3, ...bad } });
      expect(isErr(r)).toBe(true);
    }
    expect(calls).toEqual([]);
  });
});

describe("get_configuration sync block", () => {
  it("adds a sync block built from the raw document, not from psaIntegration/syncActive", async () => {
    install(configDoc({
      attrs: { "psa-integration": null, "sync-active": false },
      relationships: { "adapters-resources": { data: [{ id: "900", type: "adapters-resources" }] } },
      included: [{ id: "900", type: "adapters-resources", attributes: { "adapter-name": "datto-rmm" } }],
    }));
    const client = await connect();
    const r = await client.callTool({ name: "get_configuration", arguments: { id: "3" } });
    const body = text(r);
    const json = JSON.parse(body.slice(body.indexOf("{"), body.lastIndexOf("}") + 1)) as { sync: { synced: unknown; sources: string[] }; syncActive: unknown };
    expect(json.syncActive).toBe(false);
    expect(json.sync.synced).toBe(true);
    expect(json.sync.sources).toContain("datto-rmm");
  });
});

describe("tool listing", () => {
  it("lists update_configuration with the card and the confirm arguments", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const t = tools.find((x) => x.name === "update_configuration");
    expect(t?._meta?.["ui/resourceUri"]).toBe("ui://itglue/change-card.html");
    const props = Object.keys((t?.inputSchema as { properties: Record<string, unknown> }).properties);
    expect(props).toEqual(expect.arrayContaining(["id", "confirm", "expected_updated_at", "notes", "hostname"]));
    expect(props).not.toContain("restricted");
  });
});
