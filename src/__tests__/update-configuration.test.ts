/**
 * update_configuration and the sync detection behind it (fake JSON:API fixtures only).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../mcp-server.js";
import { detectConfigSync } from "../configuration-sync.js";
import { CONFIG_FIELDS, SYNCED_EDITABLE_FIELDS } from "../configuration-update.js";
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

const SYNCED_CASES: Array<[string, RawDoc]> = [
  ["RMM-synced", RMM_SYNCED],
  ["Autotask-only synced", PSA_SYNCED],
];
const REFUSED_VALUES: Record<string, unknown> = {
  hostname: "new-host.example.test",
  primary_ip: "192.0.2.10",
  mac_address: "00:00:5E:00:53:01",
  notes: "new notes",
};
const UNKNOWN_CASES: Array<[string, RawDoc, boolean]> = [
  ["include rejected", MANUAL, true],
  ["adapters-resources relationship absent", configDoc({}), false],
];

describe("update_configuration on a synced record (purchased_at only)", () => {
  it("SYNCED_EDITABLE_FIELDS is exactly purchased_at", () => {
    expect([...SYNCED_EDITABLE_FIELDS]).toEqual(["purchased_at"]);
  });

  describe.each(SYNCED_CASES)("%s", (_n, doc) => {
    it.each(Object.keys(REFUSED_VALUES))("refuses %s on its own in the preview and writes nothing", async (field) => {
      const { calls } = install(doc);
      const client = await connect();
      const r = await client.callTool({ name: "update_configuration", arguments: { id: 3, [field]: REFUSED_VALUES[field] } });
      expect(isErr(r)).toBe(true);
      expect(text(r)).toContain(`cannot change ${field}`);
      expect(text(r)).toContain("accept only purchased_at");
      expect(text(r)).toContain("Autotask / Datto RMM");
      expect(writes(calls)).toEqual([]);
    });

    it("allows purchased_at, previews with a sync block and writes only it on confirm", async () => {
      const { calls } = install(doc);
      const client = await connect();
      const prev = JSON.parse(text(await client.callTool({ name: "update_configuration", arguments: { id: 3, purchased_at: "2025-02-01" } })));
      expect(prev.preview).toBe(true);
      expect(prev.sync.synced).toBe(true);
      expect(prev._card.warnings.join(" ")).toContain("accept only purchased_at");
      expect(writes(calls)).toEqual([]);
      const done = await client.callTool({ name: "update_configuration", arguments: prev._card.confirmArgs });
      expect(isErr(done)).toBe(false);
      const w = writes(calls);
      expect(w).toHaveLength(1);
      expect(w[0].body).toEqual({ data: { type: "configurations", attributes: { purchased_at: "2025-02-01" } } });
    });

    it("refuses a mixed request whole, even on confirm", async () => {
      const { calls } = install(doc);
      const client = await connect();
      const args = { id: 3, purchased_at: "2025-02-01", hostname: "h.example.test", notes: "n" };
      const r = await client.callTool({ name: "update_configuration", arguments: args });
      expect(isErr(r)).toBe(true);
      expect(text(r)).toContain("hostname, notes");
      const c = await client.callTool({ name: "update_configuration", arguments: { ...args, confirm: true, expected_updated_at: T0 } });
      expect(isErr(c)).toBe(true);
      expect(writes(calls)).toEqual([]);
    });
  });

  it("a Datto RMM signal alongside Autotask still refuses hostname", async () => {
    install(configDoc({
      relationships: { "adapters-resources": { data: [{ id: "910", type: "adapters-resources" }] }, "rmm-records": { data: [{ id: "911", type: "rmm-records" }] } },
      included: [{ id: "910", type: "adapters-resources", attributes: { "integration-type": "autotask" } }],
    }));
    const r = await (await connect()).callTool({ name: "update_configuration", arguments: { id: 3, hostname: "h" } });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("accept only purchased_at");
  });

  it("surfaces a 422 at confirm cleanly, with error title/detail only", async () => {
    const { calls } = install(PSA_SYNCED);
    const client = await connect();
    const prev = JSON.parse(text(await client.callTool({ name: "update_configuration", arguments: { id: 3, purchased_at: "2025-02-01" } })));
    const inner = mockFetch.getMockImplementation() as (u: string, i?: RequestInit) => Promise<unknown>;
    mockFetch.mockImplementation((u: string, i?: RequestInit) => {
      if ((i?.method ?? "GET") === "PATCH") {
        const b = { errors: [{ title: "Unprocessable Entity", detail: "Attributes other than archived, purchased_at cannot be updated for a synced resource", source: { secret: "SHOULD-NOT-LEAK" } }] };
        return Promise.resolve({ ok: false, status: 422, text: () => Promise.resolve(JSON.stringify(b)), json: () => Promise.resolve(b) });
      }
      return inner(u, i);
    });
    const r = await client.callTool({ name: "update_configuration", arguments: prev._card.confirmArgs });
    expect(isErr(r)).toBe(true);
    expect(text(r)).toContain("HTTP 422");
    expect(text(r)).toContain("Unprocessable Entity");
    expect(text(r)).toContain("cannot be updated for a synced resource");
    expect(text(r)).toContain("nothing was written");
    expect(text(r)).not.toContain("SHOULD-NOT-LEAK");
    expect(calls.length).toBeGreaterThan(0);
  });
});

describe("update_configuration on an unknown-sync record (fail closed)", () => {
  describe.each(UNKNOWN_CASES)("%s", (_n, doc, failIncludes) => {
    it.each(["purchased_at", "notes", "hostname"])("refuses %s and writes nothing", async (field) => {
      const { calls } = install(doc, { failIncludes });
      const client = await connect();
      const v = field === "purchased_at" ? "2025-02-01" : "x";
      const r = await client.callTool({ name: "update_configuration", arguments: { id: 3, [field]: v } });
      expect(isErr(r)).toBe(true);
      expect(text(r)).toContain("could not determine whether this configuration is synced");
      expect(text(r)).toContain("will not write any field");
      expect(writes(calls)).toEqual([]);
    });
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
    expect(SYNCED_EDITABLE_FIELDS).toEqual(["purchased_at"]);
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
