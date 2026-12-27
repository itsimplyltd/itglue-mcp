/**
 * create_flexible_asset `domains`, and the free-text warning on create and update previews.
 * All ids and names are made up; fetch is stubbed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../index";
import { FREE_TEXT_WARNING } from "../flexible-asset-update";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { unwrapUntrusted } from "./unwrap.js";

const TYPE = "900";
const ORG = "66";
const NEW_ID = "801";
const OLD_ID = "700";

type F = { key: string; kind: string; required?: boolean; title?: boolean; tagType?: string };
const FIELDS: F[] = [
  { key: "type", kind: "Select", required: true, title: true },
  { key: "domain-s", kind: "Tag", required: true, tagType: "Domains" },
  { key: "notes", kind: "Textbox" },
  { key: "host", kind: "Text" },
  { key: "seats", kind: "Number" },
];
const domain = (id: number, name: string, org = ORG, extra: Record<string, unknown> = {}) => ({
  id: String(id), type: "domains", attributes: { name, "organization-id": Number(org), ...extra },
});
const DOMAINS = [domain(11, "alpha.example"), domain(12, "Beta.example"), domain(13, "twice.example"), domain(14, "twice.example"), domain(15, "secret.example", ORG, { restricted: true }), domain(16, "other.example", "77")];

const resp = (body: unknown, status = 200) =>
  Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });
const tag = (ids: number[]) => ({ type: "Domains", values: ids.map((id) => ({ id, name: `d${id}` })) });

function install(o: { fields?: F[]; domainStatus?: number; readBack?: Record<string, unknown> } = {}) {
  let posted: Record<string, unknown> = {};
  mockFetch.mockImplementation((url: string, init: RequestInit = {}) => {
    if (url.includes("/domains")) return o.domainStatus ? resp({ errors: [{ title: "Nope" }] }, o.domainStatus) : resp({ data: DOMAINS });
    if (/\/organizations\/\d+/.test(url)) return resp({ data: { id: ORG, type: "organizations", attributes: { name: "ORG" } } });
    if (url.includes("/flexible_asset_types/")) {
      return resp({ data: (o.fields ?? FIELDS).map((f, i) => ({ id: String(7000 + i), attributes: { "name-key": f.key, name: f.key, kind: f.kind, required: f.required ?? false, "use-for-title": f.title ?? false, ...(f.kind === "Select" ? { "default-value": "Cloud\nOther" } : {}), ...(f.tagType ? { "tag-type": f.tagType } : {}) } })) });
    }
    if (init.method === "POST") {
      posted = JSON.parse(init.body as string).data.attributes.traits;
      return resp({ data: { id: NEW_ID, type: "flexible-assets", attributes: {} } });
    }
    if (url.includes(`/flexible_assets/${NEW_ID}`)) {
      const traits = o.readBack ?? Object.fromEntries(Object.entries(posted).map(([k, v]) => [k, Array.isArray(v) ? tag(v as number[]) : v]));
      return resp({ data: { id: NEW_ID, type: "flexible-assets", attributes: { "organization-id": Number(ORG), "flexible-asset-type-id": Number(TYPE), traits } } });
    }
    if (url.includes(`/flexible_assets/${OLD_ID}`)) {
      return resp({ data: { id: OLD_ID, type: "flexible-assets", attributes: { "organization-id": Number(ORG), "flexible-asset-type-id": Number(TYPE), name: "Old", "updated-at": "2026-01-01T00:00:00Z", traits: { type: "Cloud", "domain-s": tag([11]) } } } });
    }
    if (url.includes("/flexible_assets")) return resp({ data: [] });
    return resp({}, 404);
  });
}
const posts = () => mockFetch.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === "POST");
const domainReads = () => mockFetch.mock.calls.filter((c) => String(c[0]).includes("/domains"));

async function call(name: string, args: Record<string, unknown>) {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "fa-domains-test", version: "1.0.0" });
  await client.connect(ct);
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content?: Array<{ text?: string }> };
  return { error: r.isError === true, text: unwrapUntrusted(r.content?.[0]?.text ?? "") };
}
const args = (extra: Record<string, unknown> = {}) => ({
  organization_id: ORG, flexible_asset_type_id: TYPE, traits: { type: "Cloud" }, domains: ["alpha.example"], ...extra,
});
const create = (a: Record<string, unknown>) => call("create_flexible_asset", a);
async function preview(a: Record<string, unknown>, tool = "create_flexible_asset") {
  const r = await call(tool, a);
  expect(r.text).not.toMatch(/^Error/);
  expect(r.error).toBe(false);
  return JSON.parse(r.text);
}
async function refused(a: Record<string, unknown>, message: string) {
  const r = await create(a);
  expect(r.error).toBe(true);
  expect(r.text).toContain(message);
  expect(r.text.toLowerCase()).toContain("nothing was written");
  expect(posts()).toHaveLength(0);
}

const originalEnv = process.env;
beforeEach(() => {
  mockFetch.mockReset();
  process.env = { ...originalEnv, ITGLUE_FA_WRITABLE_TYPE_IDS: TYPE, ITGLUE_FA_CREATE_CLIENT_TYPES: `${TYPE}:all`, ITGLUE_FA_DOMAIN_TYPE_IDS: TYPE };
  delete process.env.ITGLUE_FA_CREATE_ORG_IDS;
  delete process.env.ITGLUE_FA_LINK_KINDS;
});
afterEach(() => {
  process.env = originalEnv;
});

describe("create_flexible_asset domains", () => {
  it("previews the names, then creates with the ids and verifies", async () => {
    install();
    const a = args({ domains: ["ALPHA.example.", "beta.example"] });
    const p = await preview(a);
    expect(posts()).toHaveLength(0);
    expect(p.traits["domain-s"]).toEqual([11, 12]);
    expect(p.links["domain-s"]).toEqual(["alpha.example", "Beta.example"]);
    expect(JSON.stringify(p._card)).toContain("alpha.example; Beta.example");
    expect(JSON.stringify(p._card)).toContain("ALPHA.example.");
    const r = JSON.parse((await create({ ...a, confirm: true, preview_token: p.preview_token })).text);
    expect(r.verification.verified).toBe(true);
    expect(JSON.parse((posts()[0][1] as RequestInit).body as string).data.attributes.traits).toEqual({ type: "Cloud", "domain-s": [11, 12] });
  });

  it("reports a domain IT Glue did not save", async () => {
    install({ readBack: { type: "Cloud", "domain-s": tag([12]) } });
    const p = await preview(args());
    const r = await create({ ...args(), confirm: true, preview_token: p.preview_token });
    expect(r.error).toBe(true);
    expect(r.text).toContain("CREATED BUT VERIFICATION FAILED");
  });

  it.each([
    ["changed", { domains: ["beta.example"] }],
    ["added to", { domains: ["alpha.example", "beta.example"] }],
    ["left out", { domains: undefined }],
  ])("refuses a token when the domains are %s", async (_l, extra) => {
    install();
    const p = await preview(args());
    await refused({ ...args(extra), confirm: true, preview_token: p.preview_token }, "does not match these arguments");
  });

  it.each([
    ["an unknown domain", ["nowhere.example"]],
    ["another organisation's domain", ["other.example"]],
    ["a restricted domain", ["secret.example"]],
  ])("refuses %s with the same wording", async (_l, domains) => {
    install();
    await refused(args({ domains }), "not in this organisation's IT Glue domain list, or not available through this connector");
  });

  it("refuses a name listed twice, a failed read and a malformed list", async () => {
    install();
    await refused(args({ domains: ["twice.example"] }), "ambiguous");
    await refused(args({ domains: "alpha.example" }), "must be a list of domain names");
    await refused(args({ domains: [11] }), "must be a list of domain names");
    install({ domainStatus: 500 });
    await refused(args(), "could not be read");
  });

  it("refuses when the type is not opened for domains, before any request", async () => {
    process.env.ITGLUE_FA_DOMAIN_TYPE_IDS = "901";
    install();
    await refused(args(), "not opened for domain links");
    expect(mockFetch).not.toHaveBeenCalled();
    delete process.env.ITGLUE_FA_DOMAIN_TYPE_IDS;
    await refused(args({ domains: undefined }), "cannot be created with it");
  });

  it("says to use domains when the required field was left out", async () => {
    install();
    await refused(args({ domains: undefined }), "give the domain names in `domains`");
    await refused(args({ domains: [] }), "give the domain names in `domains`");
    expect(domainReads()).toHaveLength(0);
  });

  it("refuses domains on a type with no Domains field, or with two", async () => {
    install({ fields: [FIELDS[0]] });
    await refused(args(), "no field that links to domains");
    install({ fields: [...FIELDS, { key: "more", kind: "Tag", tagType: "Domains" }] });
    await refused(args(), "more than one field that links to domains");
  });

  it("does not let links or traits set the Domains field", async () => {
    process.env.ITGLUE_FA_LINK_KINDS = "configurations";
    install();
    await refused(args({ links: { "domain-s": [16] } }), "update_asset_domains");
    await refused(args({ traits: { type: "Cloud", "domain-s": [16] } }), "is a Tag field");
  });
});

describe("free-text warning", () => {
  it.each(["notes", "host"])("is on the create preview, card and result when %s is supplied", async (key) => {
    install();
    const a = args({ traits: { type: "Cloud", [key]: "some text" } });
    const p = await preview(a);
    expect(p.warnings).toContain(FREE_TEXT_WARNING);
    expect(JSON.stringify(p._card)).toContain("Never put a password");
    const r = JSON.parse((await create({ ...a, confirm: true, preview_token: p.preview_token })).text);
    expect(r.warnings).toContain(FREE_TEXT_WARNING);
  });

  it("is left to the password line on a type with a Password field", async () => {
    install({ fields: [...FIELDS, { key: "admin-password", kind: "Password" }] });
    const p = await preview(args({ traits: { type: "Cloud", notes: "some text" } }));
    expect(p.warnings).toHaveLength(1);
    expect(p.warnings[0]).toContain("Never put a password or key in any other field");
  });

  it("is not on a create preview without text", async () => {
    install();
    expect((await preview(args({ traits: { type: "Cloud", seats: 5 } }))).warnings ?? []).not.toContain(FREE_TEXT_WARNING);
  });

  it("is on an update preview that sets text, and not on one that clears it or sets something else", async () => {
    install();
    const p = await preview({ id: OLD_ID, traits: { notes: "some text" } }, "update_flexible_asset");
    expect(p.warnings).toEqual([FREE_TEXT_WARNING]);
    expect(JSON.stringify(p._card)).toContain("Never put a password");
    for (const traits of [{ notes: null }, { seats: 5 }]) {
      expect((await preview({ id: OLD_ID, traits }, "update_flexible_asset")).warnings).toBeUndefined();
    }
  });
});
