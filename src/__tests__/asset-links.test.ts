/**
 * update_asset_links: arguments, targets, concurrency. Which fields may be linked is in
 * link-policy.test.ts. All ids and names are made up; fetch is stubbed.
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
const ENV = { ITGLUE_FA_WRITABLE_TYPE_IDS: `111,901,${TYPE}`, ITGLUE_FA_LINK_KINDS: "configurations,locations", ITGLUE_FA_LINK_PASSWORD_FIELDS: `${TYPE}:7004` };

const resp = (body: unknown, status = 200) =>
  Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });

const tag = (type: string, ...values: [number, string, Record<string, unknown>?][]) => ({ type, values: values.map(([id, name, more]) => ({ id, name, ...more })) });

type F = { key: string; kind: string; required?: boolean; tagType?: string };
const FIELDS: F[] = [
  { key: "label", kind: "Text", required: true },
  { key: "servers", kind: "Tag", required: true, tagType: "Configurations" },
  { key: "firewall", kind: "Tag", tagType: "Configurations" },
  { key: "location", kind: "Tag", tagType: "Locations" },
  { key: "login", kind: "Tag", tagType: "Passwords" },
  { key: "contact", kind: "Tag", tagType: "Contacts" },
  { key: "mystery", kind: "Tag" },
  { key: "on", kind: "Checkbox" },
  { key: "doc", kind: "Tag", tagType: "Documents" },
];
const BASE: Record<string, unknown> = {
  label: "Main", servers: tag("Configurations", [1, "SRV-01"]), firewall: tag("Configurations", [2, "FW-01"]), on: true,
};

function asset(traits: Record<string, unknown>, updatedAt = T1, extra: Record<string, unknown> = {}) {
  return { data: { id: "700", type: "flexible-assets", attributes: { name: "LAN", "organization-id": ORG, "flexible-asset-type-id": Number(TYPE), "updated-at": updatedAt, traits, ...extra } } };
}
const record = (id: number, attrs: Record<string, unknown> = {}) => ({
  data: { id: String(id), type: "records", attributes: { "organization-id": ORG, name: `REC-${id}`, ...attrs } },
});

interface Opts { gets: unknown[]; fields?: F[]; records?: Record<string, unknown>; patchStatus?: number }
/** `records` is keyed "<path>/<id>"; a key that is absent answers 404. */
function install(o: Opts) {
  const gets = [...o.gets];
  mockFetch.mockImplementation((url: string, init: RequestInit = {}) => {
    const rec = /\/(configurations|locations|passwords|contacts)\/(\d+)/.exec(url);
    if (rec) {
      const hit = o.records?.[`${rec[1]}/${rec[2]}`];
      return hit ? resp(hit) : resp({ errors: [{ title: "Not found" }] }, 404);
    }
    if (url.includes("/flexible_asset_types/")) {
      return resp({ data: (o.fields ?? FIELDS).map((f, i) => ({ id: String(7000 + i), attributes: { "name-key": f.key, name: f.key, kind: f.kind, required: f.required ?? false, ...(f.tagType ? { "tag-type": f.tagType } : {}) } })) });
    }
    if (init.method === "PATCH") return o.patchStatus ? resp({ errors: [{ title: "Unprocessable" }] }, o.patchStatus) : resp(asset({}));
    return resp(gets.length > 1 ? gets.shift() : gets[0]);
  });
}
const patches = () => mockFetch.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === "PATCH");
const sentTraits = () => JSON.parse((patches()[0][1] as RequestInit).body as string).data.attributes.traits;
const recordUrls = () => mockFetch.mock.calls.map((c) => String(c[0])).filter((u) => /\/(configurations|locations|passwords|contacts)\/\d+/.test(u));

async function call(args: Record<string, unknown>) {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "asset-links-test", version: "1.0.0" });
  await client.connect(ct);
  const r = (await client.callTool({ name: "update_asset_links", arguments: args })) as { isError?: boolean; content?: Array<{ text?: string }> };
  return { error: r.isError === true, text: unwrapUntrusted(r.content?.[0]?.text ?? "") };
}
const edit = (field: string, args: Record<string, unknown>) => call({ id: 700, field, ...args });
const GO = { confirm: true, expected_updated_at: T1 };
const active = { "configuration-status-name": "Active", "configuration-type-name": "Server" };

const originalEnv = process.env;
beforeEach(() => {
  mockFetch.mockReset();
  process.env = { ...originalEnv, ...ENV };
});
afterEach(() => {
  process.env = originalEnv;
});

describe("update_asset_links arguments", () => {
  it.each([
    ["no ids", {}, "at least one record id"],
    ["empty lists", { add: [], remove: [] }, "at least one record id"],
    ["a non-list", { add: 3 }, "must be a list"],
    ["zero", { add: [0] }, "positive integer"],
    ["a leading zero", { add: ["03"] }, "positive integer"],
    ["a fraction", { add: [1.5] }, "positive integer"],
    ["a path", { add: ["3/../4"] }, "positive integer"],
    ["a name", { remove: ["SRV-01"] }, "positive integer"],
    ["a nested list", { add: [[3]] }, "positive integer"],
    ["51 ids", { add: Array.from({ length: 51 }, (_, i) => i + 1) }, "at most 50"],
    ["an id in both lists", { add: [3], remove: ["3"] }, "both add and remove"],
  ])("refuses %s before any request", async (_n, args, message) => {
    install({ gets: [asset(BASE)] });
    const r = await edit("firewall", args);
    expect(r.error).toBe(true);
    expect(r.text).toContain(message);
    expect(r.text).toContain("Nothing was written.");
    expect(mockFetch).not.toHaveBeenCalled();
  });
  it.each([undefined, "", "Fire Wall", 5])("refuses field %j before any request", async (field) => {
    install({ gets: [asset(BASE)] });
    expect((await call({ id: 700, field, add: [3] })).error).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("update_asset_links fields", () => {
  it.each([
    ["an unknown field", "nope", '"nope" is not a field of this asset type. Use get_flexible_asset_type_fields to see the type\'s current fields.'],
    ["a field that is not a Tag", "label", "not a Tag field"],
    ["an unsupported tag-type", "doc", 'tag-type "Documents"'],
    ["a kind this server has not enabled", "contact", "links to Contacts, which are not enabled for linking on this server"],
    ["a missing tag-type", "mystery", "no tag-type"],
  ])("refuses %s", async (_n, field, message) => {
    // A stored value with a supported type is not a fallback for a missing tag-type.
    install({ gets: [asset({ ...BASE, mystery: tag("Configurations", [8, "x"]) })], records: { "configurations/3": record(3) } });
    const r = await edit(field, { add: [3], ...GO });
    expect(r.error).toBe(true);
    expect(r.text).toContain(message);
    expect(r.text).toContain("Nothing was written.");
    expect(recordUrls()).toHaveLength(0);
    expect(patches()).toHaveLength(0);
  });
  it.each(["ConfigurationItems", "Configuration", "configurations"])("accepts the tag-type %j", async (tagType) => {
    install({ gets: [asset(BASE)], fields: FIELDS.map((f) => (f.key === "firewall" ? { ...f, tagType } : f)), records: { "configurations/3": record(3, active) } });
    expect((await edit("firewall", { add: [3] })).error).toBe(false);
  });
  it.each(["Contacts", "FlexibleAssetType: 5", ""])("refuses a stored value of type %j", async (type) => {
    install({ gets: [asset({ ...BASE, firewall: tag(type, [2, "FW-01"]) })] });
    const r = await edit("firewall", { remove: [2] });
    expect(r.error).toBe(true);
    expect(r.text).toContain("different type");
  });
});

describe("update_asset_links records to add", () => {
  it("previews in order, identifying each record, and writes nothing", async () => {
    install({ gets: [asset(BASE)], records: { "configurations/3": record(3, active), "configurations/4": record(4, active) } });
    const r = await edit("firewall", { add: [4, "3", 4] });
    const body = JSON.parse(r.text);
    expect(body.changes).toEqual([{ key: "firewall", label: "firewall", links_to: "Configurations", before: ["FW-01 (id 2)"], after: ["FW-01 (id 2)", "REC-4 (id 4, Server, Active)", "REC-3 (id 3, Server, Active)"] }]);
    expect(body._card.tool).toBe("update_asset_links");
    expect(body._card.confirmArgs).toEqual({ id: "700", field: "firewall", add: ["4", "3"], ...GO });
    expect(recordUrls()).toHaveLength(2);
    expect(patches()).toHaveLength(0);
  });

  it("shows the status of a configuration being removed, and still removes one that cannot be read", async () => {
    install({ gets: [asset(BASE)], records: { "configurations/2": record(2, { ...active, "configuration-status-name": "Inactive" }) } });
    expect(JSON.parse((await edit("firewall", { remove: [2] })).text).changes[0].before).toEqual(["REC-2 (id 2, Server, Inactive)"]);
    install({ gets: [asset(BASE)] });
    const r = await edit("firewall", { remove: [2] });
    expect(r.error).toBe(false);
    expect(JSON.parse(r.text).changes[0].before).toEqual(["FW-01 (id 2)"]);
  });

  it("adds and removes, holds every other trait unchanged and verifies", async () => {
    const after = { ...BASE, firewall: tag("Configurations", [3, "REC-3"]) };
    install({ gets: [asset(BASE), asset(BASE), asset(after, T2)], records: { "configurations/3": record(3, active) } });
    const r = await edit("firewall", { add: [3], remove: [2], ...GO });
    expect(r.error).toBe(false);
    expect(patches()).toHaveLength(1);
    expect(sentTraits()).toEqual({ label: "Main", servers: [1], firewall: [3], on: true });
    expect(JSON.parse(r.text).verification.verified).toBe(true);
  });

  it("links a location, identified by name and id", async () => {
    install({ gets: [asset(BASE)], records: { "locations/6": record(6, { name: "HQ" }) } });
    expect(JSON.parse((await edit("location", { add: [6] })).text).changes[0].after).toEqual(["HQ (id 6)"]);
  });

  it.each([
    ["unreadable", undefined],
    ["restricted", record(3, { restricted: true, name: "SECRET-NAME" })],
    ["in another organisation", record(3, { "organization-id": 987654, "organization-name": "OTHER-ORG", name: "SECRET-NAME" })],
    ["without an organisation", record(3, { "organization-id": null, name: "SECRET-NAME" })],
    ["archived elsewhere", record(3, { "organization-id": 987654, archived: true, name: "SECRET-NAME" })],
    ["archived and restricted", record(3, { restricted: true, archived: true, name: "SECRET-NAME" })],
  ])("refuses the whole call with one wording when a record is %s", async (_n, hit) => {
    install({ gets: [asset(BASE)], records: { "configurations/4": record(4, active), ...(hit ? { "configurations/3": hit } : {}) } });
    const r = await edit("firewall", { add: [4, 3], ...GO });
    expect(r.error).toBe(true);
    expect(r.text).toBe("Error: Configuration 3 cannot be linked: it could not be read, or is not available to this record. Nothing was written.");
    expect(patches()).toHaveLength(0);
  });

  it("refuses an archived record of the same organisation and says so", async () => {
    install({ gets: [asset(BASE)], records: { "configurations/3": record(3, { ...active, archived: true }) } });
    const r = await edit("firewall", { add: [3], ...GO });
    expect(r.error).toBe(true);
    expect(r.text).toContain("REC-3 (id 3, Server, Active) is archived");
    expect(r.text).toContain("Nothing was written.");
    expect(patches()).toHaveLength(0);
  });

  it("allows a configuration that is not Active, with a warning", async () => {
    install({ gets: [asset(BASE)], records: { "configurations/3": record(3, { "configuration-status-name": "Inactive" }) } });
    const body = JSON.parse((await edit("firewall", { add: [3] })).text);
    expect(body.warnings).toEqual(['REC-3 (id 3, type not recorded, Inactive) has status "Inactive", not Active.']);
    expect(body._card.confirmArgs).not.toBeNull();
  });

  it("never shows or sends a password or OTP, even when IT Glue returns one", async () => {
    const SECRETS = ["PW-SECRET", "OTP-SECRET", "NOTE-SECRET", "https://secret.example"];
    const secret = { password: "PW-SECRET", "otp-secret": "OTP-SECRET", notes: "NOTE-SECRET", url: "https://secret.example" };
    const stored = tag("Passwords", [5, "Old login", { username: "old", ...secret }]);
    const before = { ...BASE, login: stored };
    const after = { ...BASE, login: tag("Passwords", [5, "Old login"], [9, "Router"]) };
    const records = { "passwords/9": record(9, { name: "Router", username: "admin", ...secret }) };

    install({ gets: [asset(before)], records });
    const preview = await edit("login", { add: [9] });
    expect(JSON.parse(preview.text).changes[0].after).toEqual(["Old login (id 5, username old)", "Router (id 9, username admin)"]);
    expect(recordUrls()[0]).toContain("show_password=false");

    install({ gets: [asset(before), asset(before), asset(after, T2)], records });
    const done = await edit("login", { add: [9], ...GO });
    expect(done.error).toBe(false);
    expect(sentTraits().login).toEqual([5, 9]);

    const outputs = [preview.text, done.text, String((patches()[0][1] as RequestInit).body)];
    for (const bad of [
      { records: { "passwords/9": record(9, { restricted: true, ...secret }) } },
      { records: { "passwords/9": record(9, { archived: true, ...secret }) } },
      { records: { "passwords/9": record(9, { "organization-id": 56, ...secret }) } },
    ]) {
      install({ gets: [asset(before)], ...bad });
      const r = await edit("login", { add: [9] });
      expect(r.error).toBe(true);
      outputs.push(r.text);
    }
    for (const text of outputs) for (const s of SECRETS) expect(text).not.toContain(s);
  });
});

describe("update_asset_links on Contacts fields", () => {
  const PII = { "first-name": "Jo", notes: "NOTE-SECRET", "contact-emails": [{ value: "jo@secret.example" }], "contact-phones": [{ value: "555-SECRET" }] };
  // As IT Glue embeds a linked contact: a first name, no full name and no restricted flag.
  const embedded = (...ids: number[]) => ({ type: "Contacts", values: ids.map((id) => ({ id, "first-name": "EMBEDDED-SECRET", "contact-type-name": "Other" })) });
  const before = { ...BASE, contact: embedded(11) };
  const pat = { "contacts/11": record(11, { name: "Pat Test", restricted: false, ...PII }) };
  const contact = (attrs: Record<string, unknown> = {}) => ({ ...pat, "contacts/12": record(12, { name: "Jo Test", restricted: false, ...PII, ...attrs }) });
  beforeEach(() => { process.env["ITGLUE_FA_LINK_KINDS"] = "configurations,locations,contacts"; });

  it("adds and removes, resends the other links, and shows only names and ids", async () => {
    install({ gets: [asset(before)], records: contact() });
    const preview = await edit("contact", { add: [12], remove: [11] });
    expect(preview.error, preview.text).toBe(false);
    expect(JSON.parse(preview.text).changes[0]).toMatchObject({ before: ["Pat Test (id 11)"], after: ["Jo Test (id 12)"] });
    expect(patches()).toHaveLength(0);

    const after = { ...BASE, contact: embedded(12) };
    install({ gets: [asset(before), asset(before), asset(after, T2)], records: contact() });
    const done = await edit("contact", { add: [12], remove: [11], ...GO });
    expect(done.error, done.text).toBe(false);
    expect(sentTraits()).toMatchObject({ contact: [12], servers: [1], firewall: [2] });
    for (const text of [preview.text, done.text]) expect(text).not.toMatch(/SECRET|secret\.example/);
  });

  it.each([
    ["its full name", record(11, { name: "Pat Test", restricted: false, ...PII }), "Pat Test (id 11)"],
    ["its first and last name when it has no full name", record(11, { name: "", restricted: false, "first-name": "Pat", "last-name": "Test" }), "Pat Test (id 11)"],
    ["no name when it is restricted", record(11, { name: "NAME-SECRET", restricted: true, ...PII }), "restricted contact (id 11)"],
    ["no name when IT Glue reports no restricted flag", record(11, { name: "NAME-SECRET", ...PII }), "contact that could not be read (id 11)"],
    ["no name when it has been deleted", undefined, "contact that could not be read (id 11)"],
  ])("shows a linked contact by %s, and still removes or keeps it", async (_n, linked, label) => {
    const records = { ...contact(), "contacts/11": linked };
    install({ gets: [asset(before)], records });
    const removing = await edit("contact", { remove: [11] });
    expect(removing.error, removing.text).toBe(false);
    expect(JSON.parse(removing.text).changes[0]).toMatchObject({ before: [label], after: [] });
    expect(removing.text).toContain("will be empty after this change");

    install({ gets: [asset(before), asset(before), asset({ ...BASE }, T2)], records });
    const removed = await edit("contact", { remove: [11], ...GO });
    expect(removed.error, removed.text).toBe(false);
    expect(sentTraits()).toMatchObject({ contact: [] });

    mockFetch.mockClear();
    install({ gets: [asset(before), asset(before), asset({ ...BASE, contact: embedded(11, 12) }, T2)], records });
    const kept = await edit("contact", { add: [12], ...GO });
    expect(kept.error, kept.text).toBe(false);
    expect(JSON.parse(kept.text).changes[0]).toMatchObject({ before: [label], after: [label, "Jo Test (id 12)"] });
    expect(sentTraits()).toMatchObject({ contact: [11, 12] });
    for (const r of [removing, removed, kept]) expect(r.text).not.toMatch(/SECRET|secret\.example/);
  });

  it("names every linked contact when there are more than one batch of them", async () => {
    const ids = [21, 22, 23, 24, 25, 26, 27];
    install({
      gets: [asset({ ...BASE, contact: embedded(...ids) })],
      records: Object.fromEntries(ids.map((id) => [`contacts/${id}`, record(id, { name: `Person ${id}`, restricted: id === 26 })])),
    });
    const body = JSON.parse((await edit("contact", { remove: [21] })).text);
    expect(body.changes[0].before).toEqual(ids.map((id) => (id === 26 ? "restricted contact (id 26)" : `Person ${id} (id ${id})`)));
  });

  it("previews a contact with no full name by its first and last name", async () => {
    install({ gets: [asset(BASE)], records: contact({ name: null, "last-name": "Bloggs" }) });
    expect(JSON.parse((await edit("contact", { add: [12] })).text).changes[0].after).toEqual(["Jo Bloggs (id 12)"]);
  });

  it.each([
    ["reports no restricted flag", { restricted: undefined }, "did not say whether it is restricted"],
    ["reports a restricted flag that is not true or false", { restricted: "false" }, "did not say whether it is restricted"],
    ["is restricted", { restricted: true }, "could not be read, or is not available to this record"],
    ["belongs to another organisation", { "organization-id": 56 }, "could not be read, or is not available to this record"],
    ["names no organisation", { "organization-id": null }, "could not be read, or is not available to this record"],
    ["is archived", { archived: true }, "is archived"],
  ])("refuses a contact that %s, on preview and confirm", async (_n, attrs, message) => {
    for (const go of [{}, GO]) {
      install({ gets: [asset(before)], records: contact(attrs) });
      const r = await edit("contact", { add: [12], ...go });
      expect(r.error).toBe(true);
      expect(r.text).toContain(message);
      expect(r.text).toContain("Nothing was written.");
      expect(r.text).not.toMatch(/SECRET|secret\.example/);
    }
    expect(patches()).toHaveLength(0);
  });

  it("an id is looked up as a contact, never as another kind", async () => {
    install({ gets: [asset(before)], records: { "configurations/12": record(12, active), "locations/12": record(12) } });
    expect((await edit("contact", { add: [12] })).error).toBe(true);
    expect(recordUrls().filter((u) => u.includes("/12")).length).toBeGreaterThan(0);
    expect(recordUrls().every((u) => /\/contacts\/1[12]\b/.test(u))).toBe(true);
  });
});

describe("update_asset_links removing and concurrency", () => {
  it("removes without reading the target, and warns about ids that do nothing", async () => {
    install({ gets: [asset(BASE)] });
    const body = JSON.parse((await edit("firewall", { add: [2], remove: [77] })).text);
    expect(body.warnings).toEqual(["id 2 is already on this record.", "id 77 is not on this record."]);
    expect(body._card.confirmArgs).toBeNull();
    expect(recordUrls()).toHaveLength(0);
  });

  it("refuses to remove the last link of a required field", async () => {
    install({ gets: [asset(BASE)] });
    const r = await edit("servers", { remove: [1], ...GO });
    expect(r.error).toBe(true);
    expect(r.text).toContain('"servers" (servers) is a required field and this would remove its last link');
    expect(r.text).toContain("Nothing was written.");
    expect(patches()).toHaveLength(0);
  });

  it.each([["null", null], ["missing", undefined], ["an empty list", tag("Configurations")]])(
    "removes the last link of an optional field and verifies when it comes back %s", async (_n, value) => {
      const after = { ...BASE, firewall: value };
      if (value === undefined) delete (after as Record<string, unknown>)["firewall"];
      install({ gets: [asset(BASE), asset(BASE), asset(after, T2)] });
      const r = await edit("firewall", { remove: [2], ...GO });
      expect(r.error).toBe(false);
      expect(sentTraits().firewall).toEqual([]);
      expect(JSON.parse(r.text).warnings).toEqual(['"firewall" will be empty after this change.']);
      expect(JSON.parse(r.text).verification.verified).toBe(true);
    });

  it.each([
    ["without expected_updated_at", { confirm: true }, "run the preview first"],
    ["with a stale expected_updated_at", { confirm: true, expected_updated_at: T2 }, "not the expected"],
  ])("refuses confirm %s", async (_n, extra, message) => {
    install({ gets: [asset(BASE)], records: { "configurations/3": record(3, active) } });
    const r = await edit("firewall", { add: [3], ...extra });
    expect(r.error).toBe(true);
    expect(r.text).toContain(message);
    expect(patches()).toHaveLength(0);
  });

  it("refuses a no-op confirm and a restricted flexible asset", async () => {
    install({ gets: [asset(BASE)] });
    expect((await edit("firewall", { add: [2], ...GO })).text).toContain("nothing would change");
    install({ gets: [asset(BASE, T1, { restricted: true })] });
    const r = await edit("firewall", { remove: [2] });
    expect(r.error).toBe(true);
    expect(r.text).not.toContain("FW-01");
  });

  it("fails verification when the link did not land", async () => {
    install({ gets: [asset(BASE), asset(BASE), asset(BASE, T2)], records: { "configurations/3": record(3, active) } });
    const r = await edit("firewall", { add: [3], ...GO });
    expect(r.error).toBe(true);
    expect(r.text).toContain("VERIFICATION FAILED");
  });
});

describe("personal and attached passwords", () => {
  const login = (extra: Record<string, unknown>) => record(9, { name: "Portal", username: "ops", ...extra });

  it("refuses a personal password with the wording used for an unreadable one", async () => {
    install({ gets: [asset(BASE)], records: { "passwords/9": login({ personal: true }) } });
    const personal = await edit("login", { add: [9], ...GO });
    install({ gets: [asset(BASE)] });
    const unreadable = await edit("login", { add: [9], ...GO });
    expect(personal.error).toBe(true);
    expect(personal.text).toBe(unreadable.text);
    expect(patches()).toHaveLength(0);
  });

  it.each([
    ["with a name", { "cached-resource-name": "Edge router" }, 'Portal (id 9, username ops) is attached to another record: "Edge router".'],
    ["without a name", {}, "Portal (id 9, username ops) is attached to another record."],
    ["with an empty name", { "cached-resource-name": "" }, "Portal (id 9, username ops) is attached to another record."],
  ])("allows an attached password and warns, %s", async (_n, extra, warning) => {
    install({ gets: [asset(BASE)], records: { "passwords/9": login({ "resource-id": 321, ...extra }) } });
    const body = JSON.parse((await edit("login", { add: [9] })).text);
    expect(body.warnings).toEqual([warning]);
    expect(body._card.confirmArgs).not.toBeNull();
  });

  it("gives no warning for a password that is not attached", async () => {
    install({ gets: [asset(BASE)], records: { "passwords/9": login({ personal: false, "resource-id": null }) } });
    expect(JSON.parse((await edit("login", { add: [9] })).text).warnings).toBeUndefined();
  });

  it("does not apply either rule to configurations", async () => {
    install({ gets: [asset(BASE)], records: { "configurations/3": record(3, { ...active, personal: true, "resource-id": 321, "cached-resource-name": "X" }) } });
    const r = await edit("firewall", { add: [3] });
    expect(r.error).toBe(false);
    expect(JSON.parse(r.text).warnings).toBeUndefined();
  });
});

describe("a Tag value that cannot be read as ids", () => {
  const before = { ...BASE, login: tag("Passwords", [5, "Old"]) };
  const broken = { ...BASE, login: { type: "Passwords", values: [{ name: "Old", password: "MADE-UP-SECRET" }] } };
  const records = { "passwords/9": record(9, { name: "New" }) };

  it("is reported without its contents after a refused save", async () => {
    install({ gets: [asset(before), asset(before), asset(broken)], records, patchStatus: 422 });
    const r = await edit("login", { add: [9], ...GO });
    expect(r.error).toBe(true);
    expect(r.text).toContain('login: was ["5"], now (could not be read as ids)');
    expect(r.text).not.toContain("MADE-UP-SECRET");
  });

  it("still fails verification after a save, without its contents", async () => {
    install({ gets: [asset(before), asset(before), asset(broken, T2)], records });
    const r = await edit("login", { add: [9], ...GO });
    expect(r.error).toBe(true);
    expect(r.text).toContain("VERIFICATION FAILED");
    expect(r.text).toContain("login: tag value after write cannot be read back as ids");
    expect(r.text).not.toContain("MADE-UP-SECRET");
  });
});
