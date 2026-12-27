/**
 * Tests for create_flexible_asset. All ids and values are made up; fetch is
 * stubbed, the real IT Glue API is never contacted.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../index";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { unwrapUntrusted } from "./unwrap.js";

const TYPE_ID = "900";
const ORG = "55";
const NEW_ID = "801";

type Field = { key: string; kind: string; required?: boolean; title?: boolean; options?: string };
const FIELDS: Field[] = [
  { key: "vendor-name", kind: "Text", required: true, title: true },
  { key: "notes", kind: "Textbox" },
  { key: "seats", kind: "Number" },
  { key: "renewal-date", kind: "Date" },
  { key: "tier", kind: "Select" },
  { key: "managed", kind: "Checkbox" },
  { key: "active", kind: "Checkbox" },
  { key: "contact", kind: "Tag" },
  { key: "admin-login", kind: "Password" },
  { key: "contract-file", kind: "Upload" },
];

function resp(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

function fieldsDoc(fields = FIELDS) {
  return {
    data: fields.map((f, i) => ({
      id: String(i + 1),
      type: "flexible-asset-fields",
      attributes: {
        "name-key": f.key,
        kind: f.kind,
        required: f.required ?? false,
        "use-for-title": f.title ?? false,
        ...(f.options !== undefined ? { "default-value": f.options } : {}),
      },
    })),
  };
}

function assetDoc(traits: Record<string, unknown>, id = NEW_ID) {
  return {
    data: {
      id,
      type: "flexible-assets",
      attributes: {
        "organization-id": Number(ORG),
        "flexible-asset-type-id": Number(TYPE_ID),
        "resource-url": `https://example.invalid/${ORG}/assets/${id}`,
        traits,
      },
    },
  };
}

interface RouteOpts {
  fields?: ReturnType<typeof fieldsDoc>;
  existing?: unknown[]; // records returned by the duplicate search
  readBack?: Record<string, unknown>; // traits returned by GET of the new id
}

function route(opts: RouteOpts = {}) {
  mockFetch.mockImplementation((url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    if (url.includes("/organizations/")) return resp({ data: { id: ORG, type: "organizations", attributes: { name: "Org" } } });
    if (url.includes("/flexible_asset_types/")) return resp(opts.fields ?? fieldsDoc());
    if (method === "POST") return resp(assetDoc({}));
    if (url.includes(`/flexible_assets/${NEW_ID}`)) return resp(assetDoc(opts.readBack ?? {}));
    if (url.includes("/flexible_assets")) return resp({ data: opts.existing ?? [] });
    return resp({}, 404);
  });
}

function posts() {
  return mockFetch.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === "POST");
}

async function call(args: Record<string, unknown>) {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "fa-create-test", version: "1.0.0" });
  await client.connect(ct);
  const r = (await client.callTool({ name: "create_flexible_asset", arguments: args })) as {
    isError?: boolean;
    content?: Array<{ text?: string }>;
  };
  return { error: r.isError === true, text: unwrapUntrusted(r.content?.[0]?.text ?? "") };
}

const base = (traits: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  organization_id: ORG,
  flexible_asset_type_id: TYPE_ID,
  traits,
  ...extra,
});

async function previewToken(traits: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const r = await call(base(traits, extra));
  expect(r.error).toBe(false);
  return JSON.parse(r.text).preview_token as string;
}

const originalEnv = process.env;
const GOOD = { "vendor-name": "Acme", seats: 5 };

describe("create_flexible_asset", () => {
  beforeEach(() => {
    mockFetch.mockReset();
    process.env = { ...originalEnv, ITGLUE_FA_WRITABLE_TYPE_IDS: TYPE_ID, ITGLUE_FA_CREATE_ORG_IDS: `${ORG},56` };
  });
  afterEach(() => {
    vi.useRealTimers();
    process.env = originalEnv;
  });

  it("refuses a type that is not on the allow-list", async () => {
    route();
    const r = await call({ ...base(GOOD), flexible_asset_type_id: "123" });
    expect(r.error).toBe(true);
    expect(r.text).toContain("not enabled for writes");
    expect(posts()).toHaveLength(0);
  });

  it("refuses everything when the allow-list is unset", async () => {
    delete process.env.ITGLUE_FA_WRITABLE_TYPE_IDS;
    route();
    const r = await call(base(GOOD));
    expect(r.error).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses an unknown trait key", async () => {
    route();
    const r = await call(base({ ...GOOD, nope: "x" }));
    expect(r.error).toBe(true);
    expect(r.text).toContain("not a field");
  });

  it("refuses a disallowed kind", async () => {
    route({
      fields: fieldsDoc([
        { key: "vendor-name", kind: "Text", required: true, title: true },
        { key: "section", kind: "Header" },
      ]),
    });
    const r = await call(base({ "vendor-name": "Acme", section: "x" }));
    expect(r.error).toBe(true);
    expect(r.text).toContain("does not write");
  });

  it.each(["admin-login", "contract-file"])("refuses a %s key (Password, Upload)", async (key) => {
    route();
    const r = await call(base({ ...GOOD, [key]: "x" }));
    expect(r.error).toBe(true);
    expect(r.text).toContain("can never be supplied");
    expect(posts()).toHaveLength(0);
  });

  it("refuses a Tag key in traits", async () => {
    route();
    const r = await call(base({ ...GOOD, contact: "x" }));
    expect(r.error).toBe(true);
    expect(r.text).toContain("links");
    expect(posts()).toHaveLength(0);
  });

  it("refuses when a required field is missing", async () => {
    route();
    const r = await call(base({ seats: 5 }));
    expect(r.error).toBe(true);
    expect(r.text).toContain('required field "vendor-name" was not supplied');
  });

  it("treats a type with a required Tag field as uncreatable", async () => {
    route({
      fields: fieldsDoc([
        { key: "vendor-name", kind: "Text", required: true, title: true },
        { key: "contact", kind: "Tag", required: true },
      ]),
    });
    const r = await call(base({ "vendor-name": "Acme" }));
    expect(r.error).toBe(true);
    expect(r.text).toContain("cannot be created");
    expect(posts()).toHaveLength(0);
  });

  it("validates value types", async () => {
    route();
    expect((await call(base({ ...GOOD, managed: "yes" }))).error).toBe(true);
    expect((await call(base({ ...GOOD, seats: "five" }))).error).toBe(true);
    expect((await call(base({ ...GOOD, "renewal-date": "30/06/2026" }))).error).toBe(true);
  });

  it("preview writes nothing, sends unsupplied checkboxes as false and returns a token", async () => {
    route();
    const r = await call(base({ ...GOOD, managed: true }));
    expect(r.error).toBe(false);
    const body = JSON.parse(r.text);
    expect(body.preview).toBe(true);
    expect(body.written).toBe(false);
    expect(body.organization_id).toBe(ORG);
    expect(body.flexible_asset_type_id).toBe(TYPE_ID);
    expect(body.traits).toEqual({ "vendor-name": "Acme", seats: 5, managed: true, active: false });
    expect(body.preview_token).toMatch(/^\d+\.[0-9a-f]{64}$/);
    expect(posts()).toHaveLength(0);
  });

  it("the token ignores key order but changes with any argument", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    route();
    const a = await previewToken({ "vendor-name": "Acme", seats: 5 });
    const b = await previewToken({ seats: 5, "vendor-name": "Acme" });
    const c = await previewToken({ "vendor-name": "Acme", seats: 6 });
    const d = await previewToken({ "vendor-name": "Acme", seats: 5 }, { allow_duplicate: true });
    expect(a).toBe(b);
    expect(new Set([a, c, d]).size).toBe(3);
  });

  it("confirm without a token is refused and posts nothing", async () => {
    route();
    const r = await call(base(GOOD, { confirm: true }));
    expect(r.error).toBe(true);
    expect(r.text).toContain("run the preview first and pass its preview_token; nothing was written");
    expect(posts()).toHaveLength(0);
  });

  it("confirm with a token from different arguments is refused and posts nothing", async () => {
    route();
    const token = await previewToken(GOOD);
    const r = await call(base({ ...GOOD, seats: 6 }, { confirm: true, preview_token: token }));
    expect(r.error).toBe(true);
    expect(r.text).toContain("preview_token");
    expect(posts()).toHaveLength(0);
  });

  it("flags a duplicate title (trimmed, case-insensitive) in the preview and refuses to confirm it", async () => {
    route({
      existing: [{ id: "700", type: "flexible-assets", attributes: { traits: { "vendor-name": "  ACME " } } }],
    });
    const preview = JSON.parse((await call(base(GOOD))).text);
    expect(preview.duplicateWarning).toContain("700");
    expect(preview.duplicateCheck.matchingIds).toEqual(["700"]);
    const r = await call(base(GOOD, { confirm: true, preview_token: preview.preview_token }));
    expect(r.error).toBe(true);
    expect(r.text).toContain("same title already exists");
    expect(posts()).toHaveLength(0);
  });

  it("the duplicate search is scoped to the organisation and type", async () => {
    route();
    await call(base(GOOD));
    const search = mockFetch.mock.calls.map((c) => String(c[0])).find((u) => u.includes("/flexible_assets?"));
    expect(search).toContain("filter%5Bflexible-asset-type-id%5D=900");
    expect(search).toContain("filter%5Borganization-id%5D=55");
  });

  it("allows a duplicate with allow_duplicate=true", async () => {
    route({
      existing: [{ id: "700", type: "flexible-assets", attributes: { traits: { "vendor-name": "acme" } } }],
      readBack: { "vendor-name": "Acme", seats: "5.0", active: undefined },
    });
    const token = await previewToken(GOOD, { allow_duplicate: true });
    const r = await call(base(GOOD, { allow_duplicate: true, confirm: true, preview_token: token }));
    expect(r.error).toBe(false);
    expect(posts()).toHaveLength(1);
  });

  it("skips the duplicate check, and says so, when the type has no title field", async () => {
    route({ fields: fieldsDoc([{ key: "vendor-name", kind: "Text", required: true }]) });
    const body = JSON.parse((await call(base({ "vendor-name": "Acme" }))).text);
    expect(body.duplicateCheck.checked).toBe(false);
    expect(body.duplicateCheck.note).toContain("no use-for-title field");
  });

  it("posts the JSON:API body, verifies and returns the new id and url", async () => {
    route({ readBack: { "vendor-name": "Acme", seats: "5.0", managed: true } });
    const token = await previewToken({ ...GOOD, managed: true });
    const r = await call(base({ ...GOOD, managed: true }, { confirm: true, preview_token: token }));
    expect(r.error).toBe(false);
    const body = JSON.parse(r.text);
    expect(body.written).toBe(true);
    expect(body.id).toBe(NEW_ID);
    expect(body.url).toContain(NEW_ID);
    expect(body.verification.verified).toBe(true);

    expect(posts()).toHaveLength(1);
    const [url, init] = posts()[0] as [string, RequestInit];
    expect(url).toMatch(/\/flexible_assets$/);
    expect(JSON.parse(init.body as string)).toEqual({
      data: {
        type: "flexible-assets",
        attributes: {
          "organization-id": 55,
          "flexible-asset-type-id": 900,
          traits: { "vendor-name": "Acme", seats: 5, managed: true, active: false },
        },
      },
    });
  });

  it("surfaces a verification failure with the new id", async () => {
    route({ readBack: { "vendor-name": "Different", seats: "5.0" } });
    const token = await previewToken(GOOD);
    const r = await call(base(GOOD, { confirm: true, preview_token: token }));
    expect(r.error).toBe(true);
    expect(r.text).toContain("CREATED BUT VERIFICATION FAILED");
    expect(r.text).toContain(NEW_ID);
    expect(r.text).toContain("vendor-name");
    expect(posts()).toHaveLength(1);
  });

  it("shows each field's label on the change card, or its name-key when it has none", async () => {
    const fields = fieldsDoc();
    (fields.data[0].attributes as Record<string, unknown>)["name"] = "Vendor (legal name)";
    route({ fields });
    const { changes } = JSON.parse((await call(base({ "vendor-name": "Acme", notes: "n" }))).text)._card;
    const label = (field: string) => changes.find((c: { field: string }) => c.field === field).label;
    expect(label("vendor-name")).toBe("Vendor (legal name)");
    expect(label("notes")).toBe("notes");
  });
});

describe("create_flexible_asset token and organisation gate", () => {
  const T0 = new Date("2026-01-01T00:00:00Z");
  beforeEach(() => {
    mockFetch.mockReset();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    process.env = { ...originalEnv, ITGLUE_FA_WRITABLE_TYPE_IDS: TYPE_ID, ITGLUE_FA_CREATE_ORG_IDS: ORG };
  });
  afterEach(() => {
    vi.useRealTimers();
    process.env = originalEnv;
  });

  async function refused(args: Record<string, unknown>, text: string) {
    mockFetch.mockClear();
    const r = await call(args);
    expect(r.error).toBe(true);
    expect(r.text).toContain(text);
    expect(r.text.toLowerCase()).toContain("nothing was written");
    expect(posts()).toHaveLength(0);
    expect(mockFetch).not.toHaveBeenCalled();
  }

  it("a good token passes", async () => {
    route({ readBack: { "vendor-name": "Acme", seats: "5.0" } });
    const token = await previewToken(GOOD);
    vi.setSystemTime(new Date(T0.getTime() + 599_000));
    const r = await call(base(GOOD, { confirm: true, preview_token: token }));
    expect(r.error).toBe(false);
    expect(posts()).toHaveLength(1);
  });

  it("refuses a token signed with a different secret", async () => {
    route();
    process.env.ITGLUE_FA_TOKEN_SECRET = "a".repeat(40);
    const token = await previewToken(GOOD);
    process.env.ITGLUE_FA_TOKEN_SECRET = "b".repeat(40);
    await refused(base(GOOD, { confirm: true, preview_token: token }), "does not match");
  });

  it("ignores a secret shorter than 32 characters", async () => {
    route();
    process.env.ITGLUE_FA_TOKEN_SECRET = "short";
    const token = await previewToken(GOOD);
    delete process.env.ITGLUE_FA_TOKEN_SECRET;
    const r = await call(base(GOOD, { confirm: true, preview_token: token }));
    expect(r.text).not.toContain("does not match");
  });

  it("refuses an expired token", async () => {
    route();
    const token = await previewToken(GOOD);
    vi.setSystemTime(new Date(T0.getTime() + 601_000));
    await refused(base(GOOD, { confirm: true, preview_token: token }), "expired");
  });

  it("refuses a token issued in the future", async () => {
    route();
    const token = await previewToken(GOOD);
    vi.setSystemTime(new Date(T0.getTime() - 120_000));
    await refused(base(GOOD, { confirm: true, preview_token: token }), "future");
  });

  it("refuses a malformed token", async () => {
    route();
    await refused(base(GOOD, { confirm: true, preview_token: "not-a-token" }), "run the preview first");
  });

  it("refuses a tampered argument", async () => {
    route();
    const token = await previewToken(GOOD);
    await refused(base({ ...GOOD, seats: 99 }, { confirm: true, preview_token: token }), "does not match");
  });

  it("refuses a token with a forged timestamp", async () => {
    route();
    const token = await previewToken(GOOD);
    const [ts, mac] = token.split(".");
    await refused(base(GOOD, { confirm: true, preview_token: `${Number(ts) + 5}.${mac}` }), "does not match");
  });

  it("refuses an organisation that is not listed, preview and confirm", async () => {
    route();
    await refused(base(GOOD, { organization_id: "77" }), "ITGLUE_FA_CREATE_ORG_IDS");
    await refused(
      base(GOOD, { organization_id: "77", confirm: true, preview_token: `1.${"0".repeat(64)}` }),
      "ITGLUE_FA_CREATE_ORG_IDS"
    );
  });

  it("an empty or unset org list refuses everywhere", async () => {
    route();
    process.env.ITGLUE_FA_CREATE_ORG_IDS = "";
    await refused(base(GOOD), "ITGLUE_FA_CREATE_ORG_IDS");
    delete process.env.ITGLUE_FA_CREATE_ORG_IDS;
    await refused(base(GOOD), "ITGLUE_FA_CREATE_ORG_IDS");
  });
});

describe("create_flexible_asset: Select options", () => {
  const SEL = fieldsDoc([
    { key: "vendor-name", kind: "Text", required: true, title: true },
    // whitespace, CRLF and blank lines around the options
    { key: "tier", kind: "Select", options: "  Gold \r\n\nSilver\n   \n Bronze  \n" },
    { key: "free-select", kind: "Select", options: "  \n\n" },
  ]);
  beforeEach(() => {
    mockFetch.mockReset();
    process.env = { ...originalEnv, ITGLUE_FA_WRITABLE_TYPE_IDS: TYPE_ID, ITGLUE_FA_CREATE_ORG_IDS: ORG };
  });
  afterEach(() => {
    process.env = originalEnv;
  });

  it("refuses a bad Select value on preview, naming the field and options", async () => {
    route({ fields: SEL });
    const r = await call(base({ "vendor-name": "Acme", tier: "Platinum" }));
    expect(r.error).toBe(true);
    expect(r.text).toContain('"tier"');
    expect(r.text).toContain('"Gold", "Silver", "Bronze"');
    expect(r.text).toContain("Nothing was written.");
  });

  it("refuses a bad Select value on confirm too", async () => {
    // Preview while the type has no options (so a token can be issued for the bad value),
    // then confirm against a definition that does have them.
    route({ fields: fieldsDoc([{ key: "vendor-name", kind: "Text", required: true, title: true }, { key: "tier", kind: "Select" }]) });
    const token = await previewToken({ "vendor-name": "Acme", tier: "gold" });
    route({ fields: SEL });
    const r = await call(base({ "vendor-name": "Acme", tier: "gold" }, { confirm: true, preview_token: token }));
    expect(r.error).toBe(true);
    expect(r.text).toContain("Nothing was written.");
    expect(posts()).toHaveLength(0);
  });

  it("matches exactly (case-sensitive) and passes a valid value", async () => {
    route({ fields: SEL, readBack: { "vendor-name": "Acme", tier: "Silver" } });
    const token = await previewToken({ "vendor-name": "Acme", tier: "Silver" });
    const r = await call(base({ "vendor-name": "Acme", tier: "Silver" }, { confirm: true, preview_token: token }));
    expect(r.error).toBe(false);
    expect(posts()).toHaveLength(1);
  });

  it("does not block when a Select field has no parseable options", async () => {
    route({ fields: SEL });
    const r = await call(base({ "vendor-name": "Acme", "free-select": "anything" }));
    expect(r.error).toBe(false);
  });
});

describe("create_flexible_asset: unvalidated Select values (ITG-018 follow-up)", () => {
  const F = fieldsDoc([
    { key: "vendor-name", kind: "Text", required: true, title: true },
    { key: "tier", kind: "Select", options: "Gold\nSilver" },
    { key: "free-select", kind: "Select", options: "  \n" },
  ]);
  beforeEach(() => {
    mockFetch.mockReset();
    process.env = { ...originalEnv, ITGLUE_FA_WRITABLE_TYPE_IDS: TYPE_ID, ITGLUE_FA_CREATE_ORG_IDS: ORG };
  });
  afterEach(() => {
    process.env = originalEnv;
  });

  it("flags an empty-options Select in the preview and the written result", async () => {
    const traits = { "vendor-name": "Acme", "free-select": "Whatever" };
    route({ fields: F, readBack: traits });
    const p = JSON.parse((await call(base(traits))).text);
    expect(p.unvalidated_select_fields).toEqual(["free-select"]);
    expect(p.warning).toContain("free-select");
    expect(p.warning).toContain("were not checked");
    const r = await call(base(traits, { confirm: true, preview_token: p.preview_token }));
    expect(r.error).toBe(false);
    const w = JSON.parse(r.text);
    expect(w.written).toBe(true);
    expect(w.unvalidated_select_fields).toEqual(["free-select"]);
    expect(w.warning).toContain("free-select");
    expect(posts()).toHaveLength(1);
  });

  it("does not flag a Select with options and a valid value", async () => {
    const traits = { "vendor-name": "Acme", tier: "Gold" };
    route({ fields: F, readBack: traits });
    const p = JSON.parse((await call(base(traits))).text);
    expect(p.unvalidated_select_fields).toBeUndefined();
    expect(p.warning).toBeUndefined();
    const w = JSON.parse((await call(base(traits, { confirm: true, preview_token: p.preview_token }))).text);
    expect(w.written).toBe(true);
    expect(w.unvalidated_select_fields).toBeUndefined();
    expect(w.warning).toBeUndefined();
  });

  it("still refuses an invalid value when options exist", async () => {
    route({ fields: F });
    const r = await call(base({ "vendor-name": "Acme", tier: "Platinum" }));
    expect(r.error).toBe(true);
    expect(r.text).toContain("Nothing was written.");
  });

  it("does not flag when no Select field is set", async () => {
    const traits = { "vendor-name": "Acme" };
    route({ fields: F, readBack: traits });
    const p = JSON.parse((await call(base(traits))).text);
    expect(p.unvalidated_select_fields).toBeUndefined();
    expect(p.warning).toBeUndefined();
    const w = JSON.parse((await call(base(traits, { confirm: true, preview_token: p.preview_token }))).text);
    expect(w.unvalidated_select_fields).toBeUndefined();
    expect(w.warning).toBeUndefined();
  });
});

describe("create_flexible_asset: unvalidated Select gaps closed (ITG-018 follow-up)", () => {
  const F = fieldsDoc([
    { key: "vendor-name", kind: "Text", required: true, title: true },
    { key: "free-select", kind: "Select", options: "  \n" },
  ]);
  beforeEach(() => {
    mockFetch.mockReset();
    process.env = { ...originalEnv, ITGLUE_FA_WRITABLE_TYPE_IDS: TYPE_ID, ITGLUE_FA_CREATE_ORG_IDS: ORG };
  });
  afterEach(() => {
    process.env = originalEnv;
  });

  it("flags an empty-string value on an empty-options Select", async () => {
    route({ fields: F });
    const p = JSON.parse((await call(base({ "vendor-name": "Acme", "free-select": "" }))).text);
    expect(p.unvalidated_select_fields).toEqual(["free-select"]);
  });

  it("carries the warning on the verification-failed error", async () => {
    const traits = { "vendor-name": "Acme", "free-select": "Whatever" };
    route({ fields: F, readBack: { "vendor-name": "Different", "free-select": "Whatever" } });
    const p = JSON.parse((await call(base(traits))).text);
    const r = await call(base(traits, { confirm: true, preview_token: p.preview_token }));
    expect(r.error).toBe(true);
    expect(r.text).toContain("CREATED BUT VERIFICATION FAILED");
    expect(r.text).toContain("unvalidated_select_fields");
    expect(r.text).toContain("were not checked");
  });
});
