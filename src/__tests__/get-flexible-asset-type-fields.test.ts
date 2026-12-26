/**
 * Tests for get_flexible_asset_type_fields. All ids and values are made up;
 * fetch is stubbed, the real IT Glue API is never contacted.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../index";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const TYPE_ID = "1001";

const FIELDS = [
  { key: "vendor-name", label: "Vendor Name", kind: "Text", required: true, title: true, order: 1 },
  { key: "tier", label: "Tier", kind: "Select", order: 2, options: " Gold\n\nSilver \n" },
  { key: "contact", label: "Contact", kind: "Tag", order: 3 },
  { key: "admin-login", label: "Admin Login", kind: "Password", order: 4 },
  { key: "contract-file", label: "Contract File", kind: "Upload", order: 5 },
  { key: "section", label: "Section", kind: "Header", order: 6 },
  { key: "legacy-select", label: "Legacy", kind: "Select", order: 7, legacyOptions: "One\r\nTwo" },
  { key: "empty-select", label: "Empty", kind: "Select", order: 8 },
  { key: "seats", label: "Seats", kind: "Number", order: 0 },
  { key: "login-link", label: "Login", kind: "Tag", order: 9, tagType: "Passwords" },
];

function resp(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

function route() {
  mockFetch.mockImplementation((url: string) => {
    if (url.includes(`/flexible_asset_types/${TYPE_ID}/relationships/flexible_asset_fields`)) {
      return resp({
        data: FIELDS.map((f, i) => ({
          id: String(i + 1),
          type: "flexible-asset-fields",
          attributes: {
            "name-key": f.key,
            name: f.label,
            kind: f.kind,
            required: f.required ?? false,
            "use-for-title": f.title ?? false,
            order: f.order,
            ...("tagType" in f ? { "tag-type": (f as { tagType: string }).tagType } : {}),
            ...("legacyOptions" in f ? { options: (f as { legacyOptions: string }).legacyOptions } : {}),
            ...(f.options !== undefined ? { "default-value": f.options } : {}),
          },
        })),
      });
    }
    if (url.includes(`/flexible_asset_types/${TYPE_ID}`)) {
      return resp({ data: { id: TYPE_ID, type: "flexible-asset-types", attributes: { name: "Test Vendors" } } });
    }
    return resp({}, 404);
  });
}

async function call(args: Record<string, unknown>) {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "fa-fields-test", version: "1.0.0" });
  await client.connect(ct);
  const r = (await client.callTool({ name: "get_flexible_asset_type_fields", arguments: args })) as {
    isError?: boolean;
    content?: Array<{ text?: string }>;
  };
  return { error: r.isError === true, text: r.content?.[0]?.text ?? "" };
}

describe("get_flexible_asset_type_fields", () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it("returns name_key, label, kind, required, options and settable in field order", async () => {
    route();
    const r = await call({ flexible_asset_type_id: TYPE_ID });
    expect(r.error).toBe(false);
    const body = JSON.parse(r.text);
    expect(body.flexible_asset_type_id).toBe(TYPE_ID);
    expect(body.name).toBe("Test Vendors");
    expect(body.fields.map((f: { name_key: string }) => f.name_key)).toEqual([
      "seats", "vendor-name", "tier", "contact", "admin-login", "contract-file", "section", "legacy-select", "empty-select", "login-link",
    ]);
    const by = Object.fromEntries(body.fields.map((f: { name_key: string }) => [f.name_key, f]));
    expect(by["vendor-name"]).toMatchObject({ label: "Vendor Name", kind: "Text", required: true, use_for_title: true, settable: true });
    expect(by["vendor-name"]).not.toHaveProperty("options");
    expect(by["tier"]).toMatchObject({ kind: "Select", required: false, options: ["Gold", "Silver"], settable: true });
    expect(by["tier"]).not.toHaveProperty("options_unavailable");
    expect(by["seats"].settable).toBe(true);
  });

  it("falls back to the options attribute, and flags a Select with no readable options", async () => {
    route();
    const body = JSON.parse((await call({ flexible_asset_type_id: TYPE_ID })).text);
    const by = Object.fromEntries(body.fields.map((f: { name_key: string }) => [f.name_key, f]));
    expect(by["legacy-select"].options).toEqual(["One", "Two"]);
    expect(by["empty-select"]).toMatchObject({ options: [], options_unavailable: true });
    expect(by["vendor-name"]).not.toHaveProperty("options_unavailable");
  });

  it("reports links_to for Tag fields only, null when IT Glue gives no tag-type", async () => {
    route();
    const body = JSON.parse((await call({ flexible_asset_type_id: TYPE_ID })).text);
    const by = Object.fromEntries(body.fields.map((f: { name_key: string }) => [f.name_key, f]));
    expect(by["contact"].links_to).toBeNull();
    expect(by["login-link"].links_to).toBe("Passwords");
    expect(by["vendor-name"]).not.toHaveProperty("links_to");
  });

  it.each(["contact", "admin-login", "contract-file", "section"])("marks %s (Tag, Password, Upload, Header) as not settable", async (key) => {
    route();
    const body = JSON.parse((await call({ flexible_asset_type_id: TYPE_ID })).text);
    const f = body.fields.find((x: { name_key: string }) => x.name_key === key);
    expect(f.settable).toBe(false);
  });

  it.each([{ flexible_asset_type_id: "abc" }, { flexible_asset_type_id: 0 }, { flexible_asset_type_id: "-5" }, {}])(
    "refuses an invalid id %j without calling IT Glue",
    async (args) => {
      route();
      const r = await call(args);
      expect(r.error).toBe(true);
      expect(r.text).toContain("positive integer");
      expect(mockFetch).not.toHaveBeenCalled();
    }
  );

  it("makes only GET calls against type/field definitions, never records", async () => {
    route();
    await call({ flexible_asset_type_id: TYPE_ID });
    expect(mockFetch).toHaveBeenCalled();
    for (const [url, init] of mockFetch.mock.calls as [string, RequestInit | undefined][]) {
      expect(init?.method ?? "GET").toBe("GET");
      expect(url).toContain("/flexible_asset_types/");
      expect(url).not.toMatch(/\/flexible_assets(\/|\?|$)/);
    }
  });
});
