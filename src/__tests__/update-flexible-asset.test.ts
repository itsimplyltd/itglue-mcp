/**
 * Tests for update_flexible_asset. All ids and values are made up; fetch is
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
const ASSET = "700";
const T1 = "2026-01-01T00:00:00.000Z";
const T2 = "2026-01-02T00:00:00.000Z";

type Field = { key: string; kind: string; required?: boolean; options?: string };
const FIELDS: Field[] = [
  { key: "vendor-name", kind: "Text" },
  { key: "notes", kind: "Textbox" },
  { key: "seats", kind: "Number" },
  { key: "renewal-date", kind: "Date" },
  { key: "tier", kind: "Select" },
  { key: "managed", kind: "Checkbox" },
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
        ...(f.options !== undefined ? { options: f.options } : {}),
      },
    })),
  };
}

function assetDoc(
  traits: Record<string, unknown>,
  opts: { updatedAt?: string; typeId?: string; related?: number; passwords?: number } = {}
) {
  const related = opts.related ?? 2;
  const passwords = opts.passwords ?? 1;
  return {
    data: {
      id: ASSET,
      type: "flexible-assets",
      attributes: {
        "flexible-asset-type-id": Number(opts.typeId ?? TYPE_ID),
        "updated-at": opts.updatedAt ?? T1,
        traits,
      },
      relationships: {},
    },
    included: [
      ...Array.from({ length: related }, (_, i) => ({ id: `r${i}`, type: "related-items", attributes: {} })),
      ...Array.from({ length: passwords }, (_, i) => ({
        id: `p${i}`,
        type: "passwords",
        attributes: { password: "SECRET-VALUE" },
      })),
    ],
  };
}

const BASE_TRAITS = {
  "vendor-name": "Acme",
  notes: "hello",
  seats: "5.0",
  "renewal-date": "2026-06-30",
  tier: "Gold",
  managed: true,
  contact: { type: "contacts", values: [{ id: 11, name: "A" }, { id: 12, name: "B" }] },
};

/** Route fetch calls: queue of asset GET responses (last repeats), fixed fields, PATCH ack. */
function route(assetGets: unknown[], fields = fieldsDoc()) {
  const queue = [...assetGets];
  mockFetch.mockImplementation((url: string, opts: RequestInit = {}) => {
    const method = opts.method ?? "GET";
    if (url.includes("/flexible_asset_types/")) return resp(fields);
    if (method === "PATCH") return resp(assetDoc({}));
    if (url.includes("/flexible_assets/")) {
      const next = queue.length > 1 ? queue.shift() : queue[0];
      return resp(next);
    }
    return resp({}, 404);
  });
}

function patches() {
  return mockFetch.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === "PATCH");
}

async function call(args: Record<string, unknown>, opts: { raw?: boolean } = {}) {
  if (!opts.raw && args.confirm === true && args.expected_updated_at === undefined) {
    args = { ...args, expected_updated_at: T1 };
  }
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "fa-test", version: "1.0.0" });
  await client.connect(ct);
  const r = (await client.callTool({ name: "update_flexible_asset", arguments: args })) as {
    isError?: boolean;
    content?: Array<{ text?: string }>;
  };
  return { error: r.isError === true, text: unwrapUntrusted(r.content?.[0]?.text ?? "") };
}

const originalEnv = process.env;
const PT = "ITGLUE_FA_PASSWORD_PASSTHROUGH_TYPE_IDS";

describe("update_flexible_asset", () => {
  beforeEach(() => {
    mockFetch.mockReset();
    process.env = { ...originalEnv, ITGLUE_FA_WRITABLE_TYPE_IDS: TYPE_ID };
  });
  afterEach(() => {
    process.env = originalEnv;
  });

  it("refuses a type that is not on the allow-list and writes nothing", async () => {
    route([assetDoc(BASE_TRAITS, { typeId: "123" })]);
    const r = await call({ id: ASSET, traits: { notes: "x" }, confirm: true });
    expect(r.error).toBe(true);
    expect(r.text).toContain("not enabled for writes");
    expect(patches()).toHaveLength(0);
  });

  it("refuses everything when the allow-list is unset", async () => {
    delete process.env.ITGLUE_FA_WRITABLE_TYPE_IDS;
    route([assetDoc(BASE_TRAITS)]);
    const r = await call({ id: ASSET, traits: { notes: "x" }, confirm: true });
    expect(r.error).toBe(true);
    expect(patches()).toHaveLength(0);
  });

  it("rejects a non-integer id", async () => {
    const r = await call({ id: "abc", traits: { notes: "x" } });
    expect(r.error).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses an unknown trait key", async () => {
    route([assetDoc(BASE_TRAITS)]);
    const r = await call({ id: ASSET, traits: { nope: "x" } });
    expect(r.error).toBe(true);
    expect(r.text).toContain("not a field");
  });

  it.each(["contact", "admin-login", "contract-file"])(
    "refuses to write a %s field (disallowed kind)",
    async (key) => {
      route([assetDoc(BASE_TRAITS)]);
      const r = await call({ id: ASSET, traits: { [key]: "x" }, confirm: true });
      expect(r.error).toBe(true);
      expect(r.text).toMatch(/does not write|can never be supplied/);
      expect(patches()).toHaveLength(0);
    }
  );

  it("validates value types", async () => {
    route([assetDoc(BASE_TRAITS)]);
    expect((await call({ id: ASSET, traits: { managed: "yes" } })).error).toBe(true);
    expect((await call({ id: ASSET, traits: { seats: "five" } })).error).toBe(true);
    expect((await call({ id: ASSET, traits: { "renewal-date": "30/06/2026" } })).error).toBe(true);
  });

  it("preview writes nothing and lists changes, untouched keys and counts", async () => {
    route([assetDoc(BASE_TRAITS)]);
    const r = await call({ id: ASSET, traits: { notes: "changed" } });
    expect(r.error).toBe(false);
    const body = JSON.parse(r.text);
    expect(body.preview).toBe(true);
    expect(body.changes).toEqual([{ key: "notes", before: "hello", after: "changed" }]);
    expect(body.untouchedKeysResent).toContain("vendor-name");
    expect(body.untouchedKeysResent).not.toContain("notes");
    expect(body.relatedItems).toBe(2);
    expect(body.passwords).toBe(1);
    expect(body.updated_at).toBe(T1);
    expect(patches()).toHaveLength(0);
    expect(r.text).not.toContain("SECRET-VALUE");
  });

  it("write resends every trait, converts tags to ids and verifies", async () => {
    const after = { ...BASE_TRAITS, notes: "changed" };
    route([assetDoc(BASE_TRAITS), assetDoc(BASE_TRAITS), assetDoc(after, { updatedAt: T2 })]);
    const r = await call({ id: ASSET, traits: { notes: "changed" }, confirm: true, expected_updated_at: T1 });
    expect(r.error).toBe(false);
    expect(patches()).toHaveLength(1);
    const [url, opts] = patches()[0] as [string, RequestInit];
    expect(url).toBe("https://api.itglue.com/flexible_assets/" + ASSET);
    const sent = JSON.parse(opts.body as string);
    expect(sent.data.type).toBe("flexible-assets");
    expect(sent.data.attributes.traits).toEqual({
      "vendor-name": "Acme",
      notes: "changed",
      seats: "5.0",
      "renewal-date": "2026-06-30",
      tier: "Gold",
      managed: true,
      contact: [11, 12],
    });
    expect(JSON.parse(r.text).verification.verified).toBe(true);
    expect(r.text).not.toContain("SECRET-VALUE");
  });

  it("converts a single tag object to a single id", async () => {
    const traits = { ...BASE_TRAITS, contact: { id: 11, name: "A" } };
    route([assetDoc(traits), assetDoc(traits), assetDoc({ ...traits, notes: "n" }, { updatedAt: T2 })]);
    await call({ id: ASSET, traits: { notes: "n" }, confirm: true });
    const sent = JSON.parse((patches()[0][1] as RequestInit).body as string);
    expect(sent.data.attributes.traits.contact).toBe(11);
  });

  it("refuses when a tag value cannot be converted unambiguously", async () => {
    const traits = { ...BASE_TRAITS, contact: { type: "contacts", values: [{ name: "no id" }] } };
    route([assetDoc(traits)]);
    const r = await call({ id: ASSET, traits: { notes: "n" }, confirm: true });
    expect(r.error).toBe(true);
    expect(r.text).toContain("cannot be converted");
    expect(patches()).toHaveLength(0);
  });

  it("sends an absent checkbox as explicit false", async () => {
    const traits: Record<string, unknown> = { ...BASE_TRAITS };
    delete traits.managed;
    route([assetDoc(traits), assetDoc(traits), assetDoc({ ...traits, notes: "n" }, { updatedAt: T2 })]);
    const r = await call({ id: ASSET, traits: { notes: "n" }, confirm: true });
    const sent = JSON.parse((patches()[0][1] as RequestInit).body as string);
    expect(sent.data.attributes.traits.managed).toBe(false);
    expect(r.error).toBe(false);
  });

  it.each([undefined, null, "text", []])("refuses a record whose traits are %j, which a write would delete", async (traits) => {
    route([assetDoc(traits as unknown as Record<string, unknown>)]);
    for (const extra of [{}, { confirm: true }]) {
      const r = await call({ id: ASSET, traits: { notes: "n" }, ...extra });
      expect(r.error).toBe(true);
      expect(r.text).toContain("no readable traits");
    }
    expect(patches()).toHaveLength(0);
  });

  it.each(["Yes", 1, { a: 1 }])("refuses to resend a checkbox holding %j as a guess", async (managed) => {
    route([assetDoc({ ...BASE_TRAITS, managed })]);
    for (const extra of [{}, { confirm: true }]) {
      const r = await call({ id: ASSET, traits: { notes: "n" }, ...extra });
      expect(r.error).toBe(true);
      expect(r.text).toContain("cannot be read as true or false");
    }
    expect(patches()).toHaveLength(0);
  });

  it("lets a write set a checkbox whose stored value cannot be read", async () => {
    const traits = { ...BASE_TRAITS, managed: "Yes" };
    route([assetDoc(traits), assetDoc(traits), assetDoc({ ...traits, managed: true }, { updatedAt: T2 })]);
    const r = await call({ id: ASSET, traits: { managed: true }, confirm: true });
    expect(r.error).toBe(false);
    expect(JSON.parse((patches()[0][1] as RequestInit).body as string).data.attributes.traits.managed).toBe(true);
  });

  it.each([["true", true], ["false", false], ["", false], [false, false]])("reads a stored checkbox %j as %j", async (managed, want) => {
    const traits = { ...BASE_TRAITS, managed };
    route([assetDoc(traits), assetDoc(traits), assetDoc({ ...traits, notes: "n" }, { updatedAt: T2 })]);
    const r = await call({ id: ASSET, traits: { notes: "n" }, confirm: true });
    expect(r.error).toBe(false);
    expect(JSON.parse((patches()[0][1] as RequestInit).body as string).data.attributes.traits.managed).toBe(want);
  });

  it("accepts a number or numeric string and compares numerically on verify", async () => {
    const after = { ...BASE_TRAITS, seats: "7.0" };
    route([assetDoc(BASE_TRAITS), assetDoc(BASE_TRAITS), assetDoc(after, { updatedAt: T2 })]);
    const r = await call({ id: ASSET, traits: { seats: 7 }, confirm: true });
    expect(r.error).toBe(false);
    const sent = JSON.parse((patches()[0][1] as RequestInit).body as string);
    expect(sent.data.attributes.traits.seats).toBe(7);
  });

  it("resends an HTML textbox exactly as read", async () => {
    const html = "<div>Text box<br></div>";
    const traits = { ...BASE_TRAITS, notes: html };
    route([assetDoc(traits), assetDoc(traits), assetDoc({ ...traits, tier: "Silver" }, { updatedAt: T2 })]);
    await call({ id: ASSET, traits: { tier: "Silver" }, confirm: true });
    const sent = JSON.parse((patches()[0][1] as RequestInit).body as string);
    expect(sent.data.attributes.traits.notes).toBe(html);
  });

  describe("password passthrough", () => {
    const withPw = { ...BASE_TRAITS, "admin-login": 98765 };

    it("resends the password id unchanged for a passthrough type, never reporting more", async () => {
      process.env[PT] = TYPE_ID;
      route([assetDoc(withPw), assetDoc(withPw), assetDoc({ ...withPw, notes: "n" }, { updatedAt: T2 })]);
      const pre = await call({ id: ASSET, traits: { notes: "n" } });
      expect(JSON.parse(pre.text).passwordTraits).toEqual(["admin-login: link resent; the password value was not checked"]);
      expect(pre.text).not.toContain("98765");
      route([assetDoc(withPw), assetDoc(withPw), assetDoc({ ...withPw, notes: "n" }, { updatedAt: T2 })]);
      const r = await call({ id: ASSET, traits: { notes: "n" }, confirm: true });
      expect(r.error).toBe(false);
      const sent = JSON.parse((patches()[0][1] as RequestInit).body as string);
      expect(sent.data.attributes.traits["admin-login"]).toBe(98765);
      expect(r.text).not.toContain("98765");
    });

    it("refuses a non-listed type", async () => {
      process.env[PT] = "123";
      route([assetDoc(withPw)]);
      const r = await call({ id: ASSET, traits: { notes: "n" }, confirm: true });
      expect(r.error).toBe(true);
      expect(patches()).toHaveLength(0);
    });

    it("refuses a password key in the input even for a passthrough type", async () => {
      process.env[PT] = TYPE_ID;
      route([assetDoc(withPw)]);
      const r = await call({ id: ASSET, traits: { "admin-login": 1 }, confirm: true });
      expect(r.error).toBe(true);
      expect(r.text).toContain("Password");
      expect(patches()).toHaveLength(0);
    });

    it.each(["changed", "missing"])("flags a %s password id after the write", async (kind) => {
      process.env[PT] = TYPE_ID;
      const after: Record<string, unknown> = { ...withPw, notes: "n" };
      if (kind === "missing") delete after["admin-login"];
      else after["admin-login"] = 11111;
      route([assetDoc(withPw), assetDoc(withPw), assetDoc(after, { updatedAt: T2 })]);
      const r = await call({ id: ASSET, traits: { notes: "n" }, confirm: true });
      expect(r.error).toBe(true);
      expect(r.text).toContain("WRITE APPLIED BUT VERIFICATION FAILED");
      expect(r.text).toContain("admin-login");
    });

    it("surfaces a rejected PATCH clearly", async () => {
      process.env[PT] = TYPE_ID;
      const queue = [assetDoc(withPw), assetDoc(withPw)];
      mockFetch.mockImplementation((url: string, opts: RequestInit = {}) => {
        if (url.includes("/flexible_asset_types/")) return resp(fieldsDoc());
        if (opts.method === "PATCH") return resp("forbidden", 403);
        return resp(queue.length > 1 ? queue.shift() : queue[0]);
      });
      const r = await call({ id: ASSET, traits: { notes: "n" }, confirm: true });
      expect(r.error).toBe(true);
      expect(r.text).toContain("rejected the PATCH");
      expect(r.text).toContain("nothing was written");
    });
  });

  it("refuses a record whose password trait is a bare id number", async () => {
    route([assetDoc({ ...BASE_TRAITS, "admin-login": 98765 })]);
    const r = await call({ id: ASSET, traits: { notes: "n" }, confirm: true });
    expect(r.error).toBe(true);
    expect(patches()).toHaveLength(0);
  });

  it("refuses a record that holds a password value", async () => {
    route([assetDoc({ ...BASE_TRAITS, "admin-login": "something" })]);
    const r = await call({ id: ASSET, traits: { notes: "n" }, confirm: true });
    expect(r.error).toBe(true);
    expect(r.text).toContain("Password");
    expect(r.text).not.toContain("something");
    expect(patches()).toHaveLength(0);
  });

  it("refuses when updated-at changed between read and write", async () => {
    route([assetDoc(BASE_TRAITS), assetDoc(BASE_TRAITS, { updatedAt: T2 })]);
    const r = await call({ id: ASSET, traits: { notes: "n" }, confirm: true });
    expect(r.error).toBe(true);
    expect(r.text).toContain("changed during");
    expect(patches()).toHaveLength(0);
  });

  it("refuses confirm=true without expected_updated_at and sends no PATCH", async () => {
    route([assetDoc(BASE_TRAITS)]);
    const r = await call({ id: ASSET, traits: { notes: "n" }, confirm: true }, { raw: true });
    expect(r.error).toBe(true);
    expect(r.text).toContain("run the preview first");
    expect(r.text).toContain("nothing was written");
    expect(patches()).toHaveLength(0);
  });

  it("preview returns updated_at to pass back", async () => {
    route([assetDoc(BASE_TRAITS)]);
    const r = await call({ id: ASSET, traits: { notes: "n" } });
    expect(JSON.parse(r.text).updated_at).toBe(T1);
  });

  it("refuses when expected_updated_at does not match", async () => {
    route([assetDoc(BASE_TRAITS)]);
    const r = await call({ id: ASSET, traits: { notes: "n" }, confirm: true, expected_updated_at: T2 });
    expect(r.error).toBe(true);
    expect(patches()).toHaveLength(0);
  });

  it("surfaces a verification failure as an error", async () => {
    const wiped: Record<string, unknown> = { ...BASE_TRAITS, notes: "n" };
    delete wiped["vendor-name"];
    route([assetDoc(BASE_TRAITS), assetDoc(BASE_TRAITS), assetDoc(wiped, { updatedAt: T2 })]);
    const r = await call({ id: ASSET, traits: { notes: "n" }, confirm: true });
    expect(r.error).toBe(true);
    expect(r.text).toContain("WRITE APPLIED BUT VERIFICATION FAILED");
    expect(r.text).toContain("vendor-name");
  });

  it("flags a related-items count change", async () => {
    const after = { ...BASE_TRAITS, notes: "n" };
    route([assetDoc(BASE_TRAITS), assetDoc(BASE_TRAITS), assetDoc(after, { updatedAt: T2, related: 1 })]);
    const r = await call({ id: ASSET, traits: { notes: "n" }, confirm: true });
    expect(r.error).toBe(true);
    expect(r.text).toContain("related items count 2 -> 1");
  });
});

describe("update_flexible_asset: Select options", () => {
  const SEL = fieldsDoc([
    { key: "vendor-name", kind: "Text" },
    { key: "notes", kind: "Textbox" },
    { key: "tier", kind: "Select", options: "  Gold \n\nSilver\n Bronze  " },
  ]);
  beforeEach(() => {
    mockFetch.mockReset();
    process.env = { ...originalEnv, ITGLUE_FA_WRITABLE_TYPE_IDS: TYPE_ID };
  });
  afterEach(() => {
    process.env = originalEnv;
  });

  it("refuses a bad supplied Select value on preview and confirm", async () => {
    route([assetDoc({ "vendor-name": "Acme", tier: "Gold" })], SEL);
    for (const extra of [{}, { confirm: true }]) {
      const r = await call({ id: ASSET, traits: { tier: "Platinum" }, ...extra });
      expect(r.error).toBe(true);
      expect(r.text).toContain('"tier"');
      expect(r.text).toContain('"Gold", "Silver", "Bronze"');
      expect(r.text).toContain("Nothing was written.");
    }
    expect(patches()).toHaveLength(0);
  });

  it("accepts a valid Select value", async () => {
    route([assetDoc({ "vendor-name": "Acme", tier: "Gold" })], SEL);
    const r = await call({ id: ASSET, traits: { tier: "Silver" } });
    expect(r.error).toBe(false);
  });

  it("is not blocked by an existing invalid stored value when changing another field", async () => {
    const stored = { "vendor-name": "Acme", tier: "Legacy-Tier" };
    route([assetDoc(stored), assetDoc(stored), assetDoc({ ...stored, notes: "x" }, { updatedAt: T2 })], SEL);
    const r = await call({ id: ASSET, traits: { notes: "x" }, confirm: true });
    expect(r.error).toBe(false);
    expect(patches()).toHaveLength(1);
    const sent = JSON.parse((patches()[0][1] as RequestInit).body as string);
    expect(sent.data.attributes.traits.tier).toBe("Legacy-Tier");
  });
});

describe("update_flexible_asset: unvalidated Select values (ITG-018 follow-up)", () => {
  const F = fieldsDoc([
    { key: "vendor-name", kind: "Text" },
    { key: "notes", kind: "Textbox" },
    { key: "tier", kind: "Select", options: "Gold\nSilver" },
    { key: "free-select", kind: "Select", options: "  \n" },
  ]);
  const stored = { "vendor-name": "Acme", tier: "Gold" };
  beforeEach(() => {
    mockFetch.mockReset();
    process.env = { ...originalEnv, ITGLUE_FA_WRITABLE_TYPE_IDS: TYPE_ID };
  });
  afterEach(() => {
    process.env = originalEnv;
  });

  it("flags an empty-options Select in the preview and the written result", async () => {
    route([assetDoc(stored)], F);
    const p = JSON.parse((await call({ id: ASSET, traits: { "free-select": "Whatever" } })).text);
    expect(p.unvalidated_select_fields).toEqual(["free-select"]);
    expect(p.warning).toContain("free-select");
    expect(p.warning).toContain("were not checked");

    const after = { ...stored, "free-select": "Whatever" };
    route([assetDoc(stored), assetDoc(stored), assetDoc(after, { updatedAt: T2 })], F);
    const r = await call({ id: ASSET, traits: { "free-select": "Whatever" }, confirm: true });
    expect(r.error).toBe(false);
    const w = JSON.parse(r.text);
    expect(w.written).toBe(true);
    expect(w.unvalidated_select_fields).toEqual(["free-select"]);
    expect(w.warning).toContain("free-select");
    expect(patches()).toHaveLength(1);
  });

  it("does not flag a Select with options and a valid value", async () => {
    route([assetDoc(stored)], F);
    const p = JSON.parse((await call({ id: ASSET, traits: { tier: "Silver" } })).text);
    expect(p.unvalidated_select_fields).toBeUndefined();
    expect(p.warning).toBeUndefined();
    const after = { ...stored, tier: "Silver" };
    route([assetDoc(stored), assetDoc(stored), assetDoc(after, { updatedAt: T2 })], F);
    const w = JSON.parse((await call({ id: ASSET, traits: { tier: "Silver" }, confirm: true })).text);
    expect(w.written).toBe(true);
    expect(w.unvalidated_select_fields).toBeUndefined();
    expect(w.warning).toBeUndefined();
  });

  it("still refuses an invalid value when options exist", async () => {
    route([assetDoc(stored)], F);
    const r = await call({ id: ASSET, traits: { tier: "Platinum" } });
    expect(r.error).toBe(true);
    expect(r.text).toContain("Nothing was written.");
  });

  it("does not flag when no Select field is set", async () => {
    route([assetDoc(stored)], F);
    const p = JSON.parse((await call({ id: ASSET, traits: { notes: "x" } })).text);
    expect(p.unvalidated_select_fields).toBeUndefined();
    expect(p.warning).toBeUndefined();
    const after = { ...stored, notes: "x" };
    route([assetDoc(stored), assetDoc(stored), assetDoc(after, { updatedAt: T2 })], F);
    const w = JSON.parse((await call({ id: ASSET, traits: { notes: "x" }, confirm: true })).text);
    expect(w.written).toBe(true);
    expect(w.unvalidated_select_fields).toBeUndefined();
    expect(w.warning).toBeUndefined();
  });
});

describe("update_flexible_asset: unvalidated Select gaps closed (ITG-018 follow-up)", () => {
  const F = fieldsDoc([
    { key: "vendor-name", kind: "Text" },
    { key: "free-select", kind: "Select", options: "  \n" },
  ]);
  const stored = { "vendor-name": "Acme" };
  beforeEach(() => {
    mockFetch.mockReset();
    process.env = { ...originalEnv, ITGLUE_FA_WRITABLE_TYPE_IDS: TYPE_ID };
  });
  afterEach(() => {
    process.env = originalEnv;
  });

  it("flags an empty-string value on an empty-options Select", async () => {
    route([assetDoc(stored)], F);
    const p = JSON.parse((await call({ id: ASSET, traits: { "free-select": "" } })).text);
    expect(p.unvalidated_select_fields).toEqual(["free-select"]);
  });

  it("carries the warning on the verification-failed error", async () => {
    const wrong = { "vendor-name": "Changed", "free-select": "Whatever" };
    route([assetDoc(stored), assetDoc(stored), assetDoc(wrong, { updatedAt: T2 })], F);
    const r = await call({ id: ASSET, traits: { "free-select": "Whatever" }, confirm: true });
    expect(r.error).toBe(true);
    expect(r.text).toContain("WRITE APPLIED BUT VERIFICATION FAILED");
    expect(r.text).toContain("unvalidated_select_fields");
    expect(r.text).toContain("were not checked");
  });
});
