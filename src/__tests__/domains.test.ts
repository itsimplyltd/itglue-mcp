/**
 * list_domains, update_asset_domains and the refused-write reporting they share with
 * update_flexible_asset. All ids and names are made up; fetch is stubbed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../index";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { unwrapUntrusted } from "./unwrap.js";

const T1 = "2026-01-01T00:00:00.000Z";
const T2 = "2026-01-02T00:00:00.000Z";
const TYPE = "900";
const ORG = 55;
const ENV = { ITGLUE_FA_WRITABLE_TYPE_IDS: `111,${TYPE}`, ITGLUE_FA_DOMAIN_TYPE_IDS: TYPE };

const resp = (body: unknown, status = 200) =>
  Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });

const tag = (type: string, ...values: [number, string][]) => ({ type, values: values.map(([id, name]) => ({ id, name })) });
const A: [number, string] = [1, "a.example"];
const B: [number, string] = [2, "b.example"];
const domain = (id: number, name: string, extra: Record<string, unknown> = {}) => ({
  id: String(id), type: "domains",
  attributes: { "organization-id": ORG, name, "registrar-name": "Reg", "expires-on": "2027-01-01", notes: "FREE-TEXT", ...extra },
});

type F = { key: string; kind: string; required?: boolean; tagType?: string };
const FIELDS: F[] = [
  { key: "type", kind: "Text", required: true },
  { key: "domain-s", kind: "Tag", required: true, tagType: "Domains" },
  { key: "email-servers", kind: "Tag", tagType: "Configurations" },
  { key: "notes", kind: "Textbox" },
];
const BASE: Record<string, unknown> = { type: "Cloud", "domain-s": tag("Domains", A), "email-servers": tag("Configurations", [9, "srv"]) };

function asset(traits: Record<string, unknown>, updatedAt = T1, extra: Record<string, unknown> = {}) {
  return { data: { id: "700", type: "flexible-assets", attributes: { name: "Mail", "organization-id": ORG, "flexible-asset-type-id": Number(TYPE), "updated-at": updatedAt, traits, ...extra } } };
}

interface Opts { gets: unknown[]; fields?: F[]; domains?: unknown[]; domainPages?: unknown[]; domainStatus?: number; patchStatus?: number; failGetsAfterPatch?: boolean }
function install(o: Opts) {
  const gets = [...o.gets];
  const pages = [...(o.domainPages ?? [{ data: o.domains ?? [domain(1, "a.example"), domain(2, "b.example")] }])];
  let patched = false;
  mockFetch.mockImplementation((url: string, init: RequestInit = {}) => {
    if (url.includes("/relationships/domains")) return resp(pages.length > 1 ? pages.shift() : pages[0], o.domainStatus ?? 200);
    if (url.includes("/flexible_asset_types/")) {
      return resp({ data: (o.fields ?? FIELDS).map((f, i) => ({ id: String(i), attributes: { "name-key": f.key, name: f.key, kind: f.kind, required: f.required ?? false, ...(f.tagType ? { "tag-type": f.tagType } : {}) } })) });
    }
    if (init.method === "PATCH") {
      patched = true;
      return o.patchStatus ? resp({ errors: [{ title: "Unprocessable" }] }, o.patchStatus) : resp(asset({}));
    }
    if (patched && o.failGetsAfterPatch) return resp({}, 500);
    return resp(gets.length > 1 ? gets.shift() : gets[0]);
  });
}
const patches = () => mockFetch.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === "PATCH");
const sentTraits = () => JSON.parse((patches()[0][1] as RequestInit).body as string).data.attributes.traits;

async function call(name: string, args: Record<string, unknown>) {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "domains-test", version: "1.0.0" });
  await client.connect(ct);
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content?: Array<{ text?: string }> };
  return { error: r.isError === true, text: unwrapUntrusted(r.content?.[0]?.text ?? "") };
}
const edit = (args: Record<string, unknown>) => call("update_asset_domains", { id: 700, ...args });
const GO = { confirm: true, expected_updated_at: T1 };

const originalEnv = process.env;
beforeEach(() => {
  mockFetch.mockReset();
  process.env = { ...originalEnv, ...ENV };
});
afterEach(() => {
  process.env = originalEnv;
});

describe("list_domains", () => {
  it("lists one organisation's domains, sorted, without the notes field", async () => {
    install({ gets: [], domains: [domain(2, "b.example"), domain(1, "a.example")] });
    const r = await call("list_domains", { organization_id: ORG });
    const body = JSON.parse(r.text);
    expect(body.domains.map((d: { name: string }) => d.name)).toEqual(["a.example", "b.example"]);
    expect(body.domains[0]).toMatchObject({ id: "1", registrar: "Reg", expires_on: "2027-01-01" });
    expect(r.text).not.toContain("FREE-TEXT");
    expect(mockFetch.mock.calls[0][0]).toContain(`/organizations/${ORG}/relationships/domains`);
  });
  it("reads every page", async () => {
    install({ gets: [], domainPages: [{ data: [domain(1, "a.example")], meta: { "next-page": 2 } }, { data: [domain(2, "b.example")], meta: { "next-page": null } }] });
    expect(JSON.parse((await call("list_domains", { organization_id: ORG })).text).count).toBe(2);
  });
  it("says so when rows are left out because they name no organisation or another one", async () => {
    install({ gets: [], domains: [domain(1, "a.example", { "organization-id": undefined }), domain(2, "other.example", { "organization-id": 56 })] });
    const r = await call("list_domains", { organization_id: ORG });
    const body = JSON.parse(r.text);
    expect(body).toMatchObject({ count: 0, _dropped_rows: 2 });
    expect(body.warning).toContain("INCOMPLETE");
    expect(r.text).not.toContain("other.example");
  });
  it("hides restricted domains and says how many", async () => {
    install({ gets: [], domains: [domain(1, "a.example"), domain(2, "secret.example", { restricted: true })] });
    const r = await call("list_domains", { organization_id: ORG });
    expect(r.text).not.toContain("secret.example");
    expect(JSON.parse(r.text)._hidden_restricted).toBe(1);
  });
  it("reports a failed read as a tool error, not a protocol error", async () => {
    install({ gets: [], domainStatus: 404 });
    expect((await call("list_domains", { organization_id: ORG })).error).toBe(true);
  });
  it.each(["", "abc", "1/../2", 0])("refuses organization_id %j before any request", async (organization_id) => {
    expect((await call("list_domains", { organization_id })).error).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("update_asset_domains", () => {
  it("previews names before and after and writes nothing", async () => {
    install({ gets: [asset(BASE)] });
    const r = await edit({ add: ["B.Example "] });
    const body = JSON.parse(r.text);
    expect(body.changes).toEqual([{ key: "domain-s", before: ["a.example"], after: ["a.example", "b.example"] }]);
    expect(body._card.tool).toBe("update_asset_domains");
    expect(body._card.confirmArgs).toEqual({ id: "700", add: ["b.example"], ...GO });
    expect(patches()).toHaveLength(0);
  });

  it("adds and removes, resends every other trait and verifies", async () => {
    const after = { ...BASE, "domain-s": tag("Domains", B) };
    install({ gets: [asset(BASE), asset(BASE), asset(after, T2)] });
    const r = await edit({ add: ["b.example"], remove: ["a.example"], ...GO });
    expect(r.error).toBe(false);
    expect(sentTraits()).toEqual({ type: "Cloud", "domain-s": [2], "email-servers": [9] });
    expect(JSON.parse(r.text).verification.verified).toBe(true);
  });

  it("fills an empty required Domain(s) field", async () => {
    const empty = { ...BASE, "domain-s": tag("Domains") };
    install({ gets: [asset(empty), asset(empty), asset(BASE, T2)] });
    expect((await edit({ add: ["a.example"], ...GO })).error).toBe(false);
    expect(sentTraits()["domain-s"]).toEqual([1]);
  });

  it("removes a linked domain without reading the organisation's list", async () => {
    install({ gets: [asset({ ...BASE, "domain-s": tag("Domains", A, B) })], domainStatus: 500 });
    expect(JSON.parse((await edit({ remove: ["b.example"] })).text).changes[0].after).toEqual(["a.example"]);
  });

  it("fails verification when the link did not land", async () => {
    install({ gets: [asset(BASE), asset(BASE), asset(BASE, T2)] });
    const r = await edit({ add: ["b.example"], ...GO });
    expect(r.error).toBe(true);
    expect(r.text).toContain("VERIFICATION FAILED");
  });

  it.each([
    ["a domain the organisation does not have", { add: ["nope.example"] }, "not in this organisation's IT Glue domain list"],
    ["emptying the field", { remove: ["a.example"] }, "no domains"],
    ["the same name in both lists", { add: ["a.example"], remove: ["A.example"] }, "both add and remove"],
    ["no names", {}, "at least one domain"],
    ["a non-list", { add: "b.example" }, "must be a list"],
    ["confirm without expected_updated_at", { add: ["b.example"], confirm: true }, "run the preview first"],
    ["a stale expected_updated_at", { add: ["b.example"], confirm: true, expected_updated_at: T2 }, "not the expected"],
    ["a no-op confirm", { add: ["a.example"], ...GO }, "nothing would change"],
  ])("refuses %s", async (_n, args, message) => {
    install({ gets: [asset(BASE)] });
    const r = await edit(args);
    expect(r.error).toBe(true);
    expect(r.text).toContain(message);
    expect(patches()).toHaveLength(0);
  });

  it("never links a row that belongs to another organisation", async () => {
    install({ gets: [asset(BASE)], domains: [domain(2, "b.example", { "organization-id": 56 })] });
    const t = (await edit({ add: ["b.example"], ...GO })).text;
    expect(t).toContain("not in this organisation's");
    expect(t).toContain("1 row(s) IT Glue returned were left out");
    expect(patches()).toHaveLength(0);
  });

  it("refuses an ambiguous name and an unreadable domain list", async () => {
    install({ gets: [asset(BASE)], domains: [domain(2, "b.example"), domain(3, "b.example")] });
    expect((await edit({ add: ["b.example"] })).text).toContain("ambiguous");
    install({ gets: [asset(BASE)], domainStatus: 500 });
    expect((await edit({ add: ["b.example"] })).text).toContain("could not be read");
  });

  it("offers no Confirm when nothing would change", async () => {
    install({ gets: [asset(BASE)] });
    const body = JSON.parse((await edit({ add: ["a.example"] })).text);
    expect(body._card.confirmArgs).toBeNull();
    expect(body.warnings).toEqual(["a.example is already on this record."]);
  });

  it.each(["ITGLUE_FA_WRITABLE_TYPE_IDS", "ITGLUE_FA_DOMAIN_TYPE_IDS"])("refuses everything when %s is unset", async (k) => {
    delete process.env[k];
    install({ gets: [asset(BASE)] });
    expect((await edit({ add: ["b.example"], ...GO })).error).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses a type that is writable but not opened for domains", async () => {
    install({ gets: [asset(BASE, T1, { "flexible-asset-type-id": 111 })] });
    expect((await edit({ add: ["b.example"], ...GO })).text).toContain("not enabled for writes");
    expect(patches()).toHaveLength(0);
  });

  it("refuses a restricted record without showing its domains", async () => {
    install({ gets: [asset(BASE, T1, { restricted: true })] });
    const r = await edit({ add: ["b.example"] });
    expect(r.error).toBe(true);
    expect(r.text).not.toContain("a.example");
  });

  it("refuses a type with no Domains field or with two", async () => {
    install({ gets: [asset({ type: "Cloud" })], fields: [FIELDS[0], FIELDS[2]] });
    expect((await edit({ add: ["b.example"] })).text).toContain("no field that links to domains");
    install({ gets: [asset(BASE)], fields: [...FIELDS, { key: "other", kind: "Tag", tagType: "Domains" }] });
    expect((await edit({ add: ["b.example"] })).text).toContain("more than one field");
  });

  it("falls back to the stored value's type when the field reports no tag-type", async () => {
    install({ gets: [asset(BASE)], fields: FIELDS.map(({ tagType: _t, ...f }) => f) });
    expect((await edit({ add: ["b.example"] })).error).toBe(false);
  });
});

describe("refused and verified writes (update_flexible_asset)", () => {
  const upd = (extra: Record<string, unknown> = GO) => call("update_flexible_asset", { id: 700, traits: { notes: "new" }, ...extra });

  it("reports a refused write that was partly applied, even with updated-at unmoved", async () => {
    install({ gets: [asset(BASE), asset(BASE), asset({ ...BASE, notes: "new" })], patchStatus: 422 });
    const r = await upd();
    expect(r.error).toBe(true);
    expect(r.text).toContain('POSSIBLY PARTLY APPLIED: these fields now hold the requested value: notes: was null, now "new".');
    expect(r.text).not.toContain("Also changed");
    expect(r.text).not.toContain("nothing was written");
  });
  it("does not claim someone else's change was applied by the refused request", async () => {
    install({ gets: [asset(BASE), asset(BASE), asset({ ...BASE, "email-servers": tag("Configurations", [8, "x"]) }, T2)], patchStatus: 422 });
    const t = (await edit({ add: ["b.example"], ...GO })).text;
    expect(t).not.toContain("PARTLY APPLIED");
    expect(t).toContain('possibly by someone else: email-servers: was ["9"], now ["8"]');
  });
  it("recognises a requested domain link that landed despite the refusal", async () => {
    install({ gets: [asset(BASE), asset(BASE), asset({ ...BASE, "domain-s": tag("Domains", A, B) })], patchStatus: 422 });
    expect((await edit({ add: ["b.example"], ...GO })).text).toContain("requested value: domain-s");
  });
  it("shows no values when the record became restricted during a refused write", async () => {
    install({ gets: [asset(BASE), asset(BASE), asset({ ...BASE, notes: "PRIVATE" }, T1, { restricted: true })], patchStatus: 422 });
    const t = (await upd()).text;
    expect(t).toContain("restricted");
    expect(t).toContain("outcome is unknown");
    expect(t).not.toContain("PRIVATE");
  });
  it("says nothing was written only after a re-read shows no change", async () => {
    install({ gets: [asset(BASE)], patchStatus: 422 });
    expect((await upd()).text).toContain("re-read and is unchanged, so nothing was written");
  });
  it("says the outcome is unknown when the re-read fails", async () => {
    install({ gets: [asset(BASE)], patchStatus: 422, failGetsAfterPatch: true });
    const t = (await upd()).text;
    expect(t).toContain("outcome is unknown");
    expect(t).not.toContain("nothing was written");
  });
  it("accepts an unlinked Tag field that comes back missing", async () => {
    const before = { ...BASE, "email-servers": tag("Configurations") };
    const after: Record<string, unknown> = { ...BASE, notes: "new" };
    delete after["email-servers"];
    install({ gets: [asset(before), asset(before), asset(after, T2)] });
    expect((await upd()).error).toBe(false);
  });
  it.each([["empty", tag("Configurations")], ["missing", undefined]])("still fails when a linked Tag field comes back %s", async (_n, value) => {
    install({ gets: [asset(BASE), asset(BASE), asset({ ...BASE, notes: "new", "email-servers": value }, T2)] });
    const r = await upd();
    expect(r.error).toBe(true);
    expect(r.text).toContain("email-servers");
  });
  it.each([["Tag, empty list", "domain-s", tag("Domains")], ["Tag, missing", "domain-s", undefined], ["Text", "type", " "]])(
    "refuses at preview when a required field is empty (%s)", async (_n, key, value) => {
      install({ gets: [asset({ ...BASE, [key]: value })] });
      const r = await upd({});
      expect(r.error).toBe(true);
      expect(r.text).toContain(`"${key}"`);
      expect(r.text).toContain("would be empty");
    });
  it("allows the request itself to fill the empty required field", async () => {
    install({ gets: [asset({ ...BASE, type: undefined })] });
    expect((await call("update_flexible_asset", { id: 700, traits: { type: "Cloud" } })).error).toBe(false);
  });
});

describe("refused writes on the shared existing-record path (update_location)", () => {
  const loc = (attributes: Record<string, unknown>, updatedAt = T1) => ({ data: { id: "5", type: "locations", attributes: { "organization-id": 55, name: "HQ", city: "Old", notes: "n", "updated-at": updatedAt, ...attributes } } });
  async function refused(after: unknown) {
    let patched = false;
    mockFetch.mockImplementation((_u: string, init: RequestInit = {}) => {
      if (init.method === "PATCH") { patched = true; return resp({ errors: [{ title: "Unprocessable" }] }, 422); }
      return resp(patched ? after : loc({}));
    });
    return (await call("update_location", { organization_id: 55, id: 5, city: "New", ...GO })).text;
  }
  it("separates the requested value from another change", async () => {
    const t = await refused(loc({ city: "New", notes: "other" }));
    expect(t).toContain('requested value: city: was "Old", now "New".');
    expect(t).toContain('possibly by someone else: notes: was "n", now "other"');
  });
  it("calls a requested field with another value a requested field, not someone else's edit", async () => {
    const t = await refused(loc({ city: "NEW" }));
    expect(t).toContain('not to exactly the requested value: city: was "Old", now "NEW"');
    expect(t).not.toContain("someone else");
  });
  it("does not count a moved updated-at on its own", async () => {
    const t = await refused(loc({}, T2));
    expect(t).toContain("is unchanged, so nothing was written");
  });
  it("shows no values when the record became restricted", async () => {
    const t = await refused(loc({ notes: "PRIVATE", restricted: true }));
    expect(t).toContain("outcome is unknown");
    expect(t).not.toContain("PRIVATE");
  });
});

describe("ITGLUE_FA_BLOCKED_VALUES", () => {
  afterEach(() => { delete process.env.ITGLUE_FA_BLOCKED_VALUES; });
  const set = (traits: Record<string, unknown>) => call("update_flexible_asset", { id: 700, traits });
  it.each(["Approved", " approved ", "APPROVED"])("refuses to set the value %j and writes nothing", async (v) => {
    process.env.ITGLUE_FA_BLOCKED_VALUES = `111:type=Cloud; ${TYPE}:type=Approved`;
    install({ gets: [asset(BASE)] });
    const r = await set({ type: v });
    expect(r.error).toBe(true);
    expect(r.text).toContain('cannot be set to "Approved" through this connector');
    expect(mockFetch.mock.calls.some(([, i]) => i?.method === "PATCH")).toBe(false);
  });
  it("still allows other values, other types' rules, and records that already hold the value", async () => {
    process.env.ITGLUE_FA_BLOCKED_VALUES = `111:type=Cloud;${TYPE}:type=Approved`;
    install({ gets: [asset(BASE)] });
    expect((await set({ type: "Cloud" })).error).toBe(false);
    install({ gets: [asset({ ...BASE, type: "Approved" })] });
    expect((await set({ notes: "x" })).error).toBe(false);
  });
  it.each(["900", "900:type", "900:type=", "x:type=y", "900:Type=y"])("refuses every write when the entry %j cannot be read", async (entry) => {
    process.env.ITGLUE_FA_BLOCKED_VALUES = entry;
    install({ gets: [asset(BASE)] });
    expect((await set({ notes: "x" })).text).toContain("cannot be read");
  });
  it("refuses the type when the rule names a field it does not have", async () => {
    process.env.ITGLUE_FA_BLOCKED_VALUES = `${TYPE}:state=Approved`;
    install({ gets: [asset(BASE)] });
    expect((await set({ notes: "x" })).text).toContain("not a field of this asset type");
  });
  it("applies to create as well", async () => {
    process.env.ITGLUE_FA_BLOCKED_VALUES = `${TYPE}:type=Approved`;
    process.env.ITGLUE_FA_CREATE_ORG_IDS = String(ORG);
    try {
      install({ gets: [asset(BASE)], fields: [{ key: "type", kind: "Text", required: true }] });
      const r = await call("create_flexible_asset", { organization_id: ORG, flexible_asset_type_id: TYPE, traits: { type: "Approved" } });
      expect(r.error).toBe(true);
      expect(r.text).toContain("cannot be set to");
    } finally { delete process.env.ITGLUE_FA_CREATE_ORG_IDS; }
  });
});
