/**
 * Which Tag fields may be linked: one rule, checked on update_asset_links and
 * create_flexible_asset (preview and confirm) and on get_flexible_asset_type_fields' `linkable`.
 * Record, field and organisation ids are made up; fetch is stubbed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../index";
import { kindOf, parseTypeFieldIds } from "../asset-links";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { unwrapUntrusted } from "./unwrap.js";

const ORG = "55";
type F = { id?: unknown; key: string; label: string; kind?: string; tagType?: string; required?: boolean };
const title: F = { id: "8000", key: "name", label: "Name", kind: "Text" };
/** Field sets modelled on real asset types; the field ids are made up. */
const TYPES: Record<string, F[]> = {
  "39016": [title,
    { id: "8001", key: "active-directory-servers", label: "AD servers", tagType: "Configurations" },
    { id: "8002", key: "dns-servers", label: "DNS servers", tagType: "Configurations" },
    { id: "8003", key: "dhcp-servers", label: "DHCP servers", tagType: "Configurations" },
    { id: "8004", key: "site", label: "Site", tagType: "Locations" },
    { id: "8005", key: "admin-login", label: "Admin login", tagType: "Passwords" },
    { id: "8006", key: "other-login", label: "Other login", tagType: "Passwords" }],
  "39025": [title, { id: "8011", key: "firewall-devices", label: "Firewall devices", tagType: "Configurations" }],
  "39019": [title,
    { id: "8021", key: "email-servers", label: "Email servers", tagType: "Configurations" },
    { id: "8022", key: "devices-using-smtp-relay", label: "Devices using SMTP relay", tagType: "Configurations" },
    { id: "8023", key: "domain-s", label: "Domain(s)", tagType: "Domains" }],
  "39018": [title,
    { id: "8031", key: "protected-servers", label: "Protected servers", tagType: "Configurations" },
    { id: "8032", key: "local-backup-server-s", label: "Local backup server(s)", tagType: "Configurations" },
    { id: "8033", key: "contact", label: "Contact", tagType: "Contacts" }],
  "39017": [title,
    { id: "8041", key: "application-server-s", label: "Application server(s)", tagType: "Configurations" },
    { id: "8042", key: "champion", label: "Champion", tagType: "Contacts" },
    { id: "8043", key: "vendor", label: "Vendor", tagType: "Organizations" },
    { id: "8044", key: "licensing", label: "Licensing", tagType: "FlexibleAssetType: 368635" }],
  "419211": [title, { id: "8051", key: "owner", label: "Owner", tagType: "Contacts" }],
  "39219": [title, { id: "8061", key: "associated-domains", label: "Associated domains", tagType: "Domains" }],
};
const AD = "39016";

const resp = (body: unknown, status = 200) =>
  Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });

const T1 = "2026-01-01T00:00:00.000Z";
const T2 = "2026-01-02T00:00:00.000Z";
const RECORD: Record<string, unknown> = {
  "organization-id": Number(ORG), name: "SRV-01", "configuration-type-name": "Server", "configuration-status-name": "Active",
};
interface Opts { type?: string; fields?: F[]; record?: Record<string, unknown>; stored?: Record<string, unknown> }

/** A small IT Glue: one asset (id 700) and any record id, with a write applied to what is read back. */
function install(o: Opts = {}) {
  const type = o.type ?? AD;
  const fields = o.fields ?? TYPES[type];
  let traits: Record<string, unknown> = { name: "Main", ...o.stored };
  let updated = T1;
  const read = (sent: Record<string, unknown>) => Object.fromEntries(Object.entries(sent).map(([k, v]) =>
    [k, Array.isArray(v) ? { type: fields.find((f) => f.key === k)?.tagType, values: v.map((id) => ({ id, name: `REC-${id}` })) } : v]));
  const asset = () => ({ data: { id: "700", type: "flexible-assets", attributes: { name: "Main", "organization-id": Number(ORG), "flexible-asset-type-id": Number(type), "updated-at": updated, traits } } });
  mockFetch.mockImplementation((url: string, init: RequestInit = {}) => {
    const rec = /\/(configurations|locations|passwords|contacts)\/(\d+)/.exec(url);
    if (rec) return resp({ data: { id: rec[2], type: rec[1], attributes: { ...(rec[1] === "contacts" ? { restricted: false } : {}), ...(o.record ?? RECORD) } } });
    if (url.includes("/organizations/")) return resp({ data: { id: ORG, type: "organizations", attributes: { name: "ORG-55" } } });
    if (url.includes("/relationships/flexible_asset_fields")) {
      return resp({ data: fields.map((f) => ({
        ...("id" in f ? { id: f.id } : {}),
        attributes: { "name-key": f.key, name: f.label, kind: f.kind ?? "Tag", required: f.required ?? false, ...(f.tagType ? { "tag-type": f.tagType } : {}) },
      })) });
    }
    if (url.includes("/flexible_asset_types/")) return resp({ data: { id: type, attributes: { name: "Type" } } });
    if (init.method === "PATCH" || init.method === "POST") {
      traits = read(JSON.parse(init.body as string).data.attributes.traits);
      updated = T2;
    }
    return resp(asset());
  });
}
const writes = () => mockFetch.mock.calls.filter((c) => ["PATCH", "POST"].includes((c[1] as RequestInit | undefined)?.method ?? "GET"));

async function call(name: string, args: Record<string, unknown>) {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "link-policy-test", version: "1.0.0" });
  await client.connect(ct);
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content?: Array<{ text?: string }> };
  return { error: r.isError === true, text: unwrapUntrusted(r.content?.[0]?.text ?? "") };
}

const PERMISSIVE = {
  ITGLUE_FA_WRITABLE_TYPE_IDS: Object.keys(TYPES).join(","),
  ITGLUE_FA_CREATE_ORG_IDS: ORG,
  ITGLUE_FA_LINK_KINDS: "configurations,locations",
};
const originalEnv = process.env;
const set = (env: Record<string, string> = {}) => { process.env = { ...originalEnv, ...PERMISSIVE, ...env }; };
beforeEach(() => {
  mockFetch.mockReset();
  set();
});
afterEach(() => {
  process.env = originalEnv;
});

const updateArgs = (field: string) => ({ id: 700, field, add: [31] });
/** Tokens are single use, and identical arguments in one second give one token, so each token gets its own title. */
let serial = 0;
const createArgs = (field: string, type: string) => ({ organization_id: ORG, flexible_asset_type_id: type, traits: { name: `New ${serial}` }, links: { [field]: [31] } });

async function describeField(type: string, field: string) {
  const r = await call("get_flexible_asset_type_fields", { flexible_asset_type_id: type });
  return JSON.parse(r.text).fields.find((f: { name_key: string }) => f.name_key === field);
}

/** A token for exactly these create arguments, issued while the same field was linkable. */
async function tokenFor(field: string, type: string): Promise<string> {
  serial++;
  const env = process.env;
  set();
  install({ type, fields: [title, { id: "8999", key: field, label: field, tagType: "Configurations" }] });
  const r = await call("create_flexible_asset", createArgs(field, type));
  process.env = env;
  return JSON.parse(r.text).preview_token;
}

interface Outcome { linkable: unknown; reason?: string; results: [string, { error: boolean; text: string }][]; writes: number }
/** Runs one field through `linkable` and through both write paths, preview and confirm. */
async function run(field: string, o: Opts = {}): Promise<Outcome> {
  const type = o.type ?? AD;
  const token = await tokenFor(field, type);
  mockFetch.mockClear();
  const fresh = async (name: string, args: Record<string, unknown>) => { install(o); return call(name, args); };
  install(o);
  const d = await describeField(type, field);
  const results: Outcome["results"] = [
    ["update preview", await fresh("update_asset_links", updateArgs(field))],
    ["update confirm", await fresh("update_asset_links", { ...updateArgs(field), confirm: true, expected_updated_at: T1 })],
    ["create preview", await fresh("create_flexible_asset", createArgs(field, type))],
    ["create confirm", await fresh("create_flexible_asset", { ...createArgs(field, type), confirm: true, preview_token: token })],
  ];
  return { linkable: d?.linkable, reason: d?.linkable_reason, results, writes: writes().length };
}
async function allowed(field: string, o: Opts = {}) {
  const r = await run(field, o);
  for (const [path, x] of r.results) expect(x.error, `${path}: ${x.text}`).toBe(false);
  expect(r.linkable).toBe(true);
  expect(r.reason).toBeUndefined();
  expect(r.writes).toBe(2);
  return r;
}
async function refused(field: string, message: string, o: Opts & { notDefined?: boolean } = {}) {
  const r = await run(field, o);
  for (const [path, x] of r.results) {
    expect(x.error, path).toBe(true);
    expect(x.text, path).toContain(message);
    expect(x.text, path).toContain("Nothing was written.");
  }
  if (o.notDefined) expect(r.linkable).toBeUndefined();
  else {
    expect(r.linkable).toBe(false);
    expect(r.reason).toContain(message);
  }
  expect(r.writes).toBe(0);
  return r;
}

describe("links by kind", () => {
  it.each([
    ["39016", "active-directory-servers"], ["39016", "dns-servers"], ["39016", "dhcp-servers"], ["39016", "site"],
    ["39025", "firewall-devices"],
    ["39019", "email-servers"], ["39019", "devices-using-smtp-relay"],
    ["39018", "protected-servers"], ["39018", "local-backup-server-s"],
    ["39017", "application-server-s"],
  ])("type %s: %s can be linked with no per-field setting", async (type, field) => {
    await allowed(field, { type });
  });

  it.each([
    ["39019", "domain-s", "update_asset_domains"],
    ["39219", "associated-domains", "update_asset_domains"],
    ["39018", "contact", "links to Contacts, which are not enabled for linking on this server (ITGLUE_FA_LINK_KINDS)"],
    ["39017", "champion", "links to Contacts, which are not enabled"],
    ["39017", "vendor", 'tag-type "Organizations"'],
    ["39017", "licensing", 'tag-type "FlexibleAssetType: 368635"'],
    ["39016", "admin-login", "links to Passwords and is not opened for linking on this server (ITGLUE_FA_LINK_PASSWORD_FIELDS)"],
  ])("type %s: %s is refused", async (type, field, message) => {
    await refused(field, message, { type });
  });

  it.each([["39018", "contact"], ["39017", "champion"], ["419211", "owner"]])("type %s: %s can be linked once contacts are enabled", async (type, field) => {
    set({ ITGLUE_FA_LINK_KINDS: "configurations,locations,contacts" });
    await allowed(field, { type });
  });

  it("the block list still wins over an enabled contacts kind", async () => {
    set({ ITGLUE_FA_LINK_KINDS: "contacts", ITGLUE_FA_LINK_BLOCK: "419211" });
    await refused("owner", "links on asset type 419211 are turned off on this server", { type: "419211" });
  });

  it("a field added to the definition works with no settings change", async () => {
    const added: F = { id: "8100", key: "hypervisors", label: "Hypervisors", tagType: "Configurations" };
    await refused("hypervisors", "not a field of this asset type. Use get_flexible_asset_type_fields", { notDefined: true });
    await allowed("hypervisors", { fields: [...TYPES[AD], added] });
  });

  it("a renamed field works under its new name, and the old name points to the field list", async () => {
    const fields = TYPES[AD].map((f) => (f.key === "dns-servers" ? { ...f, key: "name-servers", label: "Name servers" } : f));
    await allowed("name-servers", { fields });
    await refused("dns-servers", "get_flexible_asset_type_fields", { fields, notDefined: true });
  });

  it("refuses a name shared by two fields", async () => {
    await refused("dns-servers", "more than one field", { fields: [...TYPES[AD], { id: "8101", key: "dns-servers", label: "Copy", tagType: "Locations" }] });
  });

  it("the kinds setting limits the kinds", async () => {
    set({ ITGLUE_FA_LINK_KINDS: "locations" });
    await allowed("site");
    await refused("dns-servers", "links to Configurations, which are not enabled for linking on this server (ITGLUE_FA_LINK_KINDS)");
  });

  it.each(["", "  ", ",", undefined])("no links at all when ITGLUE_FA_LINK_KINDS is %j, password fields included", async (kinds) => {
    set({ ITGLUE_FA_LINK_KINDS: kinds ?? "", ITGLUE_FA_LINK_PASSWORD_FIELDS: `${AD}:8005` });
    if (kinds === undefined) delete process.env.ITGLUE_FA_LINK_KINDS;
    for (const f of ["dns-servers", "site", "admin-login"]) await refused(f, "links are not enabled on this server (ITGLUE_FA_LINK_KINDS)");
  });

  it("a type that is not writable is not linkable", async () => {
    const token = await tokenFor("dns-servers", AD);
    set({ ITGLUE_FA_WRITABLE_TYPE_IDS: "39025" });
    install();
    const d = await describeField(AD, "dns-servers");
    expect(d).toMatchObject({ linkable: false });
    expect(d.linkable_reason).toContain("not enabled for writes");
    for (const r of [
      await call("update_asset_links", updateArgs("dns-servers")),
      await call("create_flexible_asset", { ...createArgs("dns-servers", AD), confirm: true, preview_token: token }),
    ]) expect(r.text).toContain("not enabled for writes");
  });

  it("a type ITGLUE_FA_BLOCKED_VALUES stops from being written is not linkable", async () => {
    set({ ITGLUE_FA_BLOCKED_VALUES: `${AD}:gone=Yes` });
    await refused("dns-servers", 'ITGLUE_FA_BLOCKED_VALUES on this server names "gone"');
  });
});

describe("ITGLUE_FA_LINK_BLOCK", () => {
  it("blocks a whole type and leaves others alone", async () => {
    set({ ITGLUE_FA_LINK_BLOCK: `419211;${AD}` });
    await refused("dns-servers", `links on asset type ${AD} are turned off on this server (ITGLUE_FA_LINK_BLOCK)`);
    await refused("owner", "links on asset type 419211 are turned off", { type: "419211" });
    await allowed("firewall-devices", { type: "39025" });
  });

  it("blocks single fields, still when renamed", async () => {
    set({ ITGLUE_FA_LINK_BLOCK: `${AD}:8002|8004` });
    await refused("dns-servers", '"dns-servers" is blocked from linking on this server (ITGLUE_FA_LINK_BLOCK)');
    await refused("site", "is blocked from linking");
    await allowed("dhcp-servers");
    const fields = TYPES[AD].map((f) => (f.id === "8002" ? { ...f, key: "name-servers", label: "Name servers" } : f));
    await refused("name-servers", "is blocked from linking", { fields });
  });

  it("blocks a field whose id IT Glue sends as a number", async () => {
    set({ ITGLUE_FA_LINK_BLOCK: `${AD}:8002` });
    const fields = TYPES[AD].map((f) => ({ ...f, id: Number(f.id) }));
    await refused("dns-servers", "is blocked from linking", { fields });
    await allowed("dhcp-servers", { fields });
  });

  it("an unknown field id refuses links on that type only", async () => {
    set({ ITGLUE_FA_LINK_BLOCK: `${AD}:8002|9999` });
    for (const f of ["dns-servers", "dhcp-servers"]) await refused(f, `ITGLUE_FA_LINK_BLOCK on this server names an unknown field (id 9999) for asset type ${AD}`);
    await allowed("firewall-devices", { type: "39025" });
  });
});

describe("ITGLUE_FA_LINK_PASSWORD_FIELDS", () => {
  const record = { "organization-id": Number(ORG), name: "Router", username: "admin", password: "MADE-UP-SECRET" };

  it("opens only the named Passwords field", async () => {
    set({ ITGLUE_FA_LINK_PASSWORD_FIELDS: `${AD}:8005` });
    const r = await allowed("admin-login", { record });
    for (const [, x] of r.results) expect(x.text).not.toContain("MADE-UP-SECRET");
    expect(JSON.parse(r.results[0][1].text).changes[0].after).toEqual(["Router (id 31, username admin)"]);
    await refused("other-login", "is not opened for linking", { record });
  });

  it("the block list wins", async () => {
    set({ ITGLUE_FA_LINK_PASSWORD_FIELDS: `${AD}:8005`, ITGLUE_FA_LINK_BLOCK: `${AD}:8005` });
    await refused("admin-login", "is blocked from linking", { record });
    set({ ITGLUE_FA_LINK_PASSWORD_FIELDS: `${AD}:8005`, ITGLUE_FA_LINK_BLOCK: AD });
    await refused("admin-login", "are turned off", { record });
  });

  it.each([["an unknown id", "9999", undefined], ["a Configurations field", "8002", undefined], ["a text field", "8000", undefined],
    ["a field changed to another kind", "8005", TYPES[AD].map((f) => (f.id === "8005" ? { ...f, tagType: "Configurations" } : f))],
  ])("%s refuses links on that type only", async (_n, id, fields) => {
    set({ ITGLUE_FA_LINK_PASSWORD_FIELDS: `${AD}:${id}` });
    await refused("dns-servers", `ITGLUE_FA_LINK_PASSWORD_FIELDS on this server names field id ${id}, which is not a Passwords Tag field of asset type ${AD}`, { fields });
    await allowed("firewall-devices", { type: "39025" });
  });

  it("keeps the personal and attached-to checks", async () => {
    set({ ITGLUE_FA_LINK_PASSWORD_FIELDS: `${AD}:8005` });
    install({ record: { ...record, personal: true } });
    expect((await call("update_asset_links", updateArgs("admin-login"))).text).toBe("Error: Password 31 cannot be linked: it could not be read, or is not available to this record. Nothing was written.");
    install({ record: { ...record, "resource-id": 9 } });
    expect((await call("update_asset_links", updateArgs("admin-login"))).text).toContain("is attached to another record");
  });
});

describe("a field with no readable id", () => {
  it.each([undefined, null, "", "abc", "0", {}])("%j: linkable only when nothing is listed for its type", async (id) => {
    const fields = TYPES[AD].map((f) => (f.key === "dns-servers" ? { ...f, id } : f));
    await allowed("dns-servers", { fields });
    set({ ITGLUE_FA_LINK_BLOCK: "39025:8011" });
    await allowed("dns-servers", { fields });
    set({ ITGLUE_FA_LINK_BLOCK: `${AD}:8003` });
    await refused("dns-servers", 'no readable id for "dns-servers", so it cannot be checked against ITGLUE_FA_LINK_BLOCK', { fields });
    set({ ITGLUE_FA_LINK_PASSWORD_FIELDS: `${AD}:8005` });
    await refused("dns-servers", 'no readable id for "dns-servers", so it cannot be checked against ITGLUE_FA_LINK_PASSWORD_FIELDS', { fields });
  });
});

describe("settings that cannot be read", () => {
  const BOTH = ["x", "0", "39016:", ":8001", "39016:x", "39016:0", "39016:dns-servers", "39016:8001|", "39016:|8001", "39016: 8001", "39016:8001,8002", "39016,39025", "39016:8001;x", "39016:8001;39016:8002", "39016:8001:8002", "*"];
  const CASES: [string, string][] = [
    ...["passwords", "domains", "configurations,passwords", "Configurations", "configurations;locations", "configurations locations", "all", "*"].map((v): [string, string] => ["ITGLUE_FA_LINK_KINDS", v]),
    ...[...BOTH, "39016;39016:8001", "39016;39016"].map((v): [string, string] => ["ITGLUE_FA_LINK_BLOCK", v]),
    ...[...BOTH, "39016", "39016:8005;39025"].map((v): [string, string] => ["ITGLUE_FA_LINK_PASSWORD_FIELDS", v]),
  ];
  it.each(CASES)("%s=%j refuses every link call before any request", async (name, value) => {
    const token = await tokenFor("firewall-devices", "39025");
    set({ [name]: value });
    mockFetch.mockClear();
    for (const [tool, a] of [
      ["update_asset_links", updateArgs("firewall-devices")],
      ["update_asset_links", { ...updateArgs("firewall-devices"), confirm: true, expected_updated_at: T1 }],
      ["create_flexible_asset", createArgs("firewall-devices", "39025")],
      ["create_flexible_asset", { ...createArgs("firewall-devices", "39025"), confirm: true, preview_token: token }],
    ] as [string, Record<string, unknown>][]) {
      const r = await call(tool, a);
      expect(r.error).toBe(true);
      expect(r.text).toContain(`${name} on this server is malformed`);
      expect(r.text).toContain("Nothing was written.");
    }
    expect(mockFetch).not.toHaveBeenCalled();
    install({ type: "39025" });
    const d = await describeField("39025", "firewall-devices");
    expect(d.linkable).toBe(false);
    expect(d.linkable_reason).toContain(`${name} on this server is malformed`);
  });

  it("do not stop a create without links", async () => {
    set({ ITGLUE_FA_LINK_KINDS: "junk" });
    install();
    const { links: _links, ...a } = createArgs("dns-servers", AD);
    expect((await call("create_flexible_asset", a)).error).toBe(false);
  });

  it("parses types, field lists and whole types", () => {
    expect(parseTypeFieldIds("419211; 39016:8001|8002;", true)).toEqual(new Map<string, unknown>([["419211", "all"], ["39016", ["8001", "8002"]]]));
    expect(parseTypeFieldIds(undefined, true)).toEqual(new Map());
    expect(parseTypeFieldIds("", false)).toEqual(new Map());
  });
});

describe("linkable agrees with the write path", () => {
  const TAG_TYPES = ["Configurations", "configuration", "Configuration Items", "ConfigurationItems", "Locations", "Location", "Passwords", "Password",
    "Domains", "Contacts", "Contact", "Contacts: 5", "Documents", "Organizations", "FlexibleAssetType: 368635", "Location: 5", "Passwords5", "Widgets", undefined];
  const SETTINGS: [string, Record<string, string>][] = [
    ["both kinds", {}],
    ["configurations only", { ITGLUE_FA_LINK_KINDS: "configurations" }],
    ["contacts only", { ITGLUE_FA_LINK_KINDS: "contacts" }],
    ["no kinds", { ITGLUE_FA_LINK_KINDS: "" }],
    ["another field blocked", { ITGLUE_FA_LINK_BLOCK: `${AD}:8000` }],
    ["the field blocked", { ITGLUE_FA_LINK_BLOCK: `${AD}:8200` }],
    ["the field opened for passwords", { ITGLUE_FA_LINK_PASSWORD_FIELDS: `${AD}:8200` }],
  ];
  it.each(SETTINGS)("with %s, for every kind", async (name, env) => {
    const open: unknown[] = [];
    for (const tagType of TAG_TYPES) {
      set(env);
      const r = await run("target", { fields: [title, { id: "8200", key: "target", label: "Target", ...(tagType ? { tagType } : {}) }] });
      for (const [path, x] of r.results) expect(x.error, `${tagType} ${path}`).toBe(r.linkable !== true);
      if (r.linkable === true) open.push(tagType);
    }
    const conf = TAG_TYPES.slice(0, 4);
    const loc = TAG_TYPES.slice(4, 6);
    expect(open).toEqual({
      "both kinds": [...conf, ...loc], "another field blocked": [...conf, ...loc], "configurations only": conf, "contacts only": ["Contacts", "Contact"],
      "the field opened for passwords": ["Passwords", "Password"],
    }[name] ?? []);
  });

  it("kindOf accepts only plain names of the supported kinds", () => {
    expect(kindOf("Configuration Items")?.path).toBe("configurations");
    for (const t of ["FlexibleAssetType: 368635", "FlexibleAssetType", "Location: 5", "Passwords5", "Configurations!", "", null, 5]) expect(kindOf(t), String(t)).toBeUndefined();
  });

  it("only Tag fields carry linkable", async () => {
    install();
    const name = await describeField(AD, "name");
    expect(name.id).toBe("8000");
    expect(name).not.toHaveProperty("linkable");
  });
});

describe("what the preview and result show", () => {
  it("names the field, the kind and each configuration's type", async () => {
    const stored = { "dns-servers": { type: "Configurations", values: [
      { id: 21, name: "SRV-21", "configuration-type-name": "Server" }, { id: 22, name: "SRV-22", "configuration-type-name": null }, { id: 23, name: "SRV-23" },
    ] } };
    const record = { ...RECORD, name: "PRN-31", "configuration-type-name": "Printer", "configuration-status-name": "Inactive" };
    const expected = {
      key: "dns-servers", label: "DNS servers", links_to: "Configurations",
      before: ["SRV-21 (id 21, Server)", "SRV-22 (id 22, type not recorded)", "SRV-23 (id 23)"],
      after: ["SRV-21 (id 21, Server)", "SRV-22 (id 22, type not recorded)", "SRV-23 (id 23)", "PRN-31 (id 31, Printer, Inactive)"],
    };
    for (const extra of [{}, { confirm: true, expected_updated_at: T1 }]) {
      install({ stored, record });
      const body = JSON.parse((await call("update_asset_links", { ...updateArgs("dns-servers"), ...extra })).text);
      expect(body.changes).toEqual([expected]);
      expect(body._card.changes[0].label).toBe("DNS servers (Configurations)");
    }

    install({ record });
    const p = JSON.parse((await call("create_flexible_asset", createArgs("dns-servers", AD))).text);
    const done = JSON.parse((await call("create_flexible_asset", { ...createArgs("dns-servers", AD), confirm: true, preview_token: p.preview_token })).text);
    for (const body of [p, done]) {
      expect(body.links).toEqual({ "dns-servers": ["PRN-31 (id 31, Printer, Inactive)"] });
      expect(body.link_fields).toEqual({ "dns-servers": { label: "DNS servers", links_to: "Configurations" } });
      expect(body._card.changes.find((c: { field: string }) => c.field === "dns-servers").label).toBe("DNS servers (Configurations)");
    }
  });

  it.each([undefined, null, "", " "])("says so when the type of an added configuration is %j", async (t) => {
    install({ record: { ...RECORD, "configuration-type-name": t } });
    expect((await call("update_asset_links", updateArgs("dns-servers"))).text).toContain("SRV-01 (id 31, type not recorded, Active)");
  });

  it("says nothing about a type for a location", async () => {
    install({ record: { "organization-id": Number(ORG), name: "Head office" } });
    const text = (await call("update_asset_links", updateArgs("site"))).text;
    expect(text).toContain('"Head office (id 31)"');
    expect(text).toContain('"links_to": "Locations"');
  });
});
