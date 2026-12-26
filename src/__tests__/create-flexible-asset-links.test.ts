/**
 * create_flexible_asset: links, organisations outside ITGLUE_FA_CREATE_ORG_IDS, password warnings.
 * All ids and names are made up; fetch is stubbed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../index";
import { parseCreateClientTypes } from "../flexible-asset-create";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { unwrapUntrusted } from "./unwrap.js";

const TYPE = "900";
const DEMO = "55";
const CLIENT = "66";
const OTHER = "77";
const NEW_ID = "801";

const resp = (body: unknown, status = 200) =>
  Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });

type F = { key: string; kind: string; required?: boolean; title?: boolean; tagType?: string };
const FIELDS: F[] = [
  { key: "name", kind: "Text", required: true, title: true },
  { key: "servers", kind: "Tag", tagType: "Configurations" },
  { key: "location", kind: "Tag", tagType: "Locations" },
  { key: "login", kind: "Tag", tagType: "Passwords" },
  { key: "contact", kind: "Tag", tagType: "Contacts" },
  { key: "closed", kind: "Tag", tagType: "Configurations" },
  { key: "admin-password", kind: "Password" },
  { key: "file", kind: "Upload" },
];

const record = (id: number, org: string, attrs: Record<string, unknown> = {}) => ({
  data: { id: String(id), type: "records", attributes: { "organization-id": Number(org), name: `REC-${id}`, ...attrs } },
});
const active = { "configuration-status-name": "Active" };
const tag = (type: string, ...ids: number[]) => ({ type, values: ids.map((id) => ({ id, name: `REC-${id}` })) });

interface Opts {
  fields?: F[];
  records?: Record<string, unknown>;
  org?: unknown;
  orgStatus?: number;
  readBack?: Record<string, unknown>;
  post?: () => unknown;
  existing?: unknown[];
}
function install(o: Opts = {}) {
  const records = o.records ?? {
    "configurations/3": record(3, CLIENT, active),
    "configurations/4": record(4, CLIENT, active),
    "locations/5": record(5, CLIENT),
    "passwords/6": record(6, CLIENT, { username: "admin" }),
  };
  let posted: { "organization-id": number; traits: Record<string, unknown> } | null = null;
  mockFetch.mockImplementation((url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const rec = /\/(configurations|locations|passwords)\/(\d+)/.exec(url);
    if (rec) {
      const hit = records[`${rec[1]}/${rec[2]}`];
      return hit ? resp(hit) : resp({ errors: [{ title: "Not found" }] }, 404);
    }
    const org = /\/organizations\/(\d+)/.exec(url);
    if (org) {
      if (o.orgStatus) return resp({ errors: [{ title: "Nope" }] }, o.orgStatus);
      return resp(o.org ?? { data: { id: org[1], type: "organizations", attributes: { name: `ORG-${org[1]}` } } });
    }
    if (url.includes("/flexible_asset_types/")) {
      return resp({ data: (o.fields ?? FIELDS).map((f, i) => ({ id: String(i), attributes: { "name-key": f.key, name: f.key, kind: f.kind, required: f.required ?? false, "use-for-title": f.title ?? false, ...(f.tagType ? { "tag-type": f.tagType } : {}) } })) });
    }
    if (method === "POST") {
      posted = JSON.parse(init.body as string).data.attributes;
      return o.post ? o.post() : resp({ data: { id: NEW_ID, type: "flexible-assets", attributes: {} } });
    }
    if (url.includes(`/flexible_assets/${NEW_ID}`)) {
      const traits = o.readBack ?? Object.fromEntries(Object.entries(posted?.traits ?? {}).map(([k, v]) => [k, Array.isArray(v) ? tag("x", ...(v as number[])) : v]));
      return resp({ data: { id: NEW_ID, type: "flexible-assets", attributes: { "organization-id": posted?.["organization-id"], "flexible-asset-type-id": Number(TYPE), traits } } });
    }
    if (url.includes("/flexible_assets")) return resp({ data: o.existing ?? [] });
    return resp({}, 404);
  });
}
const posts = () => mockFetch.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === "POST");
const sentTraits = () => JSON.parse((posts()[0][1] as RequestInit).body as string).data.attributes.traits;

async function call(args: Record<string, unknown>) {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "fa-links-test", version: "1.0.0" });
  await client.connect(ct);
  const r = (await client.callTool({ name: "create_flexible_asset", arguments: args })) as { isError?: boolean; content?: Array<{ text?: string }> };
  return { error: r.isError === true, text: unwrapUntrusted(r.content?.[0]?.text ?? "") };
}
const args = (extra: Record<string, unknown> = {}, org = CLIENT) => ({
  organization_id: org, flexible_asset_type_id: TYPE, traits: { name: "Main" }, ...extra,
});
async function preview(a: Record<string, unknown>) {
  const r = await call(a);
  expect(r.text).not.toMatch(/^Error/);
  expect(r.error).toBe(false);
  return JSON.parse(r.text);
}
const go = (a: Record<string, unknown>, token: string) => call({ ...a, confirm: true, preview_token: token });
async function refused(a: Record<string, unknown>, message: string) {
  const r = await call(a);
  expect(r.error).toBe(true);
  expect(r.text).toContain(message);
  expect(r.text.toLowerCase()).toContain("nothing was written");
  expect(posts()).toHaveLength(0);
  return r.text;
}

const originalEnv = process.env;
beforeEach(() => {
  mockFetch.mockReset();
  process.env = {
    ...originalEnv,
    ITGLUE_FA_WRITABLE_TYPE_IDS: `${TYPE},901`,
    ITGLUE_FA_CREATE_ORG_IDS: DEMO,
    ITGLUE_FA_CREATE_CLIENT_TYPES: `${TYPE}:${CLIENT}`,
    ITGLUE_FA_LINK_FIELDS: `${TYPE}:servers|location|login|contact`,
  };
});
afterEach(() => {
  process.env = originalEnv;
});

describe("ITGLUE_FA_CREATE_CLIENT_TYPES", () => {
  it("parses types, organisation lists and all", () => {
    expect(parseCreateClientTypes("900:66|77; 901:all;")).toEqual(new Map([["900", ["66", "77"]], ["901", "all"]]));
    expect(parseCreateClientTypes(undefined)).toEqual(new Map());
    expect(parseCreateClientTypes("")).toEqual(new Map());
  });

  const BAD = ["900", "900:", ":66", "x:66", "0:66", "900:0", "900:x", "900:*", "*:66", "900:ALL", "900:all|66", "900:66|all", "900:66|", "900:|66", "900:66,77", "900: 66", "900:66;bad", "900:66;900:77"];
  it.each(BAD)("grants nothing and says it is malformed for %j", async (setting) => {
    process.env.ITGLUE_FA_CREATE_CLIENT_TYPES = setting;
    install();
    expect(parseCreateClientTypes(setting)).toBeNull();
    await refused(args(), "malformed");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("a malformed setting leaves the demo organisation unaffected", async () => {
    process.env.ITGLUE_FA_CREATE_CLIENT_TYPES = "junk";
    install();
    expect((await preview(args({}, DEMO))).preview).toBe(true);
  });

  it.each([undefined, ""])("grants no extra permission when %j", async (setting) => {
    if (setting === undefined) delete process.env.ITGLUE_FA_CREATE_CLIENT_TYPES;
    else process.env.ITGLUE_FA_CREATE_CLIENT_TYPES = setting;
    install();
    await refused(args(), "not enabled for creating");
    expect((await preview(args({}, DEMO))).preview).toBe(true);
  });

  it("allows the named organisation only", async () => {
    install();
    expect((await preview(args())).preview).toBe(true);
    await refused(args({}, OTHER), "not enabled for creating");
  });

  it("all allows any organisation", async () => {
    process.env.ITGLUE_FA_CREATE_CLIENT_TYPES = `${TYPE}:all`;
    install();
    expect((await preview(args({}, OTHER))).organization_id).toBe(OTHER);
  });

  it("does not open a writable type that it does not name", async () => {
    install();
    await refused({ ...args(), flexible_asset_type_id: "901" }, "not enabled for creating");
  });

  it("does not open a type that is not writable", async () => {
    process.env.ITGLUE_FA_CREATE_CLIENT_TYPES = "902:all";
    install();
    await refused({ ...args(), flexible_asset_type_id: "902" }, "not enabled for writes");
  });
});

describe("organisation read", () => {
  it("shows the organisation name and id in the preview, card and result", async () => {
    install();
    const p = await preview(args());
    expect(p.organization_name).toBe(`ORG-${CLIENT}`);
    expect(JSON.stringify(p._card.changes)).toContain(`ORG-${CLIENT} (id ${CLIENT})`);
    const r = JSON.parse((await go(args(), p.preview_token)).text);
    expect(r.organization_name).toBe(`ORG-${CLIENT}`);
  });

  it.each([
    ["not found", { orgStatus: 404 }],
    ["forbidden", { orgStatus: 403 }],
    ["without a name", { org: { data: { id: CLIENT, attributes: {} } } }],
    ["restricted", { org: { data: { id: CLIENT, attributes: { name: "X", restricted: true } } } }],
  ])("refuses an organisation that is %s, on preview and confirm", async (_n, o) => {
    install();
    const token = (await preview(args())).preview_token;
    install(o as Opts);
    await refused(args(), "could not be read");
    await refused({ ...args(), confirm: true, preview_token: token }, "could not be read");
  });
});

describe("links", () => {
  const LINKS = { servers: [4, "3"], location: [5] };

  it("previews each link by name and id, sends arrays of ids and verifies them as a set", async () => {
    install({ readBack: { name: "Main", servers: tag("Configurations", 3, 4), location: tag("Locations", 5) } });
    const a = args({ links: LINKS });
    const p = await preview(a);
    expect(p.traits).toEqual({ name: "Main", servers: [4, 3], location: [5] });
    expect(p.links.servers).toEqual(["REC-4 (id 4, Active)", "REC-3 (id 3, Active)"]);
    expect(p.links.location).toEqual(["REC-5 (id 5)"]);
    expect(p._card.changes.find((c: { field: string }) => c.field === "servers").after).toContain("REC-4 (id 4");
    expect(p._card.confirmArgs.links).toEqual(LINKS);
    const r = await call(p._card.confirmArgs);
    expect(r.error).toBe(false);
    const body = JSON.parse(r.text);
    expect(body.verification.verified).toBe(true);
    expect(body.links.location).toEqual(["REC-5 (id 5)"]);
    expect(sentTraits()).toEqual({ name: "Main", servers: [4, 3], location: [5] });
  });

  it.each([
    ["a missing link", { name: "Main", servers: tag("Configurations", 3), location: tag("Locations", 5) }],
    ["an extra link", { name: "Main", servers: tag("Configurations", 3, 4, 9), location: tag("Locations", 5) }],
    ["an absent field", { name: "Main", location: tag("Locations", 5) }],
    ["an unreadable value", { name: "Main", servers: "secret-looking", location: tag("Locations", 5) }],
  ])("reports %s after the create as a verification failure", async (_n, readBack) => {
    install({ readBack });
    const a = args({ links: LINKS });
    const r = await go(a, (await preview(a)).preview_token);
    expect(r.error).toBe(true);
    expect(r.text).toContain("CREATED BUT VERIFICATION FAILED");
    expect(r.text).toContain("servers");
    expect(r.text).not.toContain("secret-looking");
  });

  it("warns about a non-Active configuration and an attached password", async () => {
    install({ records: {
      "configurations/3": record(3, CLIENT, { "configuration-status-name": "Inactive" }),
      "passwords/6": record(6, CLIENT, { username: "admin", "resource-id": 12, "cached-resource-name": "Elsewhere" }),
    } });
    const a = args({ links: { servers: [3], login: [6] } });
    const p = await preview(a);
    expect(p.warnings.join(" ")).toContain('status "Inactive"');
    expect(p.warnings.join(" ")).toContain('"Elsewhere"');
    expect(p._card.warnings.join(" ")).toContain('"Elsewhere"');
    const r = JSON.parse((await go(a, p.preview_token)).text);
    expect(r.warnings.join(" ")).toContain('"Elsewhere"');
  });

  it.each([
    ["not an object", [3], "links must be"],
    ["a non-list", { servers: 3 }, "must be a list"],
    ["an empty list", { servers: [] }, "at least one"],
    ["zero", { servers: [0] }, "positive integer"],
    ["a name", { servers: ["SRV"] }, "positive integer"],
    ["duplicates", { servers: [3, "3"] }, "more than once"],
    ["51 ids", { servers: Array.from({ length: 51 }, (_, i) => i + 1) }, "at most 50"],
    ["a bad field key", { "Bad Key": [3] }, "links must be"],
  ])("refuses %s before any request", async (_n, links, message) => {
    install();
    await refused(args({ links }), message);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ["a field not enabled for links", "closed", "not a field this tool may set links on"],
    ["a field the type does not have", "nope", "not a field"],
    ["an unsupported tag-type", "contact", 'tag-type "Contacts"'],
  ])("refuses %s", async (_n, field, message) => {
    install();
    await refused(args({ links: { [field]: [3] } }), message);
  });

  it("refuses links on a field that is not a Tag", async () => {
    process.env.ITGLUE_FA_LINK_FIELDS = `${TYPE}:name`;
    install();
    await refused(args({ links: { name: [3] } }), "not a Tag field");
  });

  it("refuses a login-type Password link when the field is not enabled", async () => {
    process.env.ITGLUE_FA_LINK_FIELDS = `${TYPE}:servers`;
    install();
    await refused(args({ links: { login: [6] } }), "not a field this tool may set links on");
  });

  it("refuses links when ITGLUE_FA_LINK_FIELDS is malformed", async () => {
    process.env.ITGLUE_FA_LINK_FIELDS = "bad";
    install();
    await refused(args({ links: { servers: [3] } }), "malformed");
  });

  it("refuses a Tag key inside traits and points to links", async () => {
    install();
    await refused(args({ traits: { name: "Main", servers: [3] } }), "`links`");
  });

  const BAD: [string, unknown][] = [
    ["in another organisation", record(3, OTHER, active)],
    ["restricted", record(3, CLIENT, { ...active, restricted: true })],
    ["archived", record(3, CLIENT, { ...active, archived: true })],
    ["unreadable", undefined],
  ];
  it.each(BAD)("refuses a target %s, on preview, with nothing POSTed", async (_n, bad) => {
    install({ records: { "configurations/3": bad } });
    await refused(args({ links: { servers: [3] } }), "cannot be linked");
  });

  it.each(BAD)("refuses a target that becomes %s between preview and confirm", async (_n, bad) => {
    const a = args({ links: { servers: [3] } });
    install();
    const token = (await preview(a)).preview_token;
    install({ records: { "configurations/3": bad } });
    await refused({ ...a, confirm: true, preview_token: token }, "cannot be linked");
  });

  it("refuses a personal password", async () => {
    install({ records: { "passwords/6": record(6, CLIENT, { personal: true }) } });
    await refused(args({ links: { login: [6] } }), "cannot be linked");
  });

  it("the token ignores number/string ids and order, and refuses a different set", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      install();
      const a = (await preview(args({ links: { servers: [3, 4], location: [5] } }))).preview_token;
      const b = (await preview(args({ links: { location: ["5"], servers: ["4", "3"] } }))).preview_token;
      const c = (await preview(args({ links: { servers: [3], location: [5] } }))).preview_token;
      const d = (await preview(args())).preview_token;
      expect(a).toBe(b);
      expect(new Set([a, c, d]).size).toBe(3);
      await refused({ ...args({ links: { servers: [3] } }), confirm: true, preview_token: a }, "does not match");
      await refused({ ...args(), confirm: true, preview_token: a }, "does not match");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("required fields", () => {
  const required = (key: string) => FIELDS.map((f) => (f.key === key ? { ...f, required: true } : f));

  it("a required Tag field is satisfied by links, and named when missing", async () => {
    install({ fields: required("servers") });
    await refused(args(), "supply it in `links`");
    await refused(args(), '"servers"');
    expect((await preview(args({ links: { servers: [3] } }))).preview).toBe(true);
  });

  it("a required Tag field not enabled for links means the type cannot be created", async () => {
    install({ fields: required("closed") });
    await refused(args(), "cannot be created");
  });

  it("a required Tag field of an unsupported tag-type means the type cannot be created", async () => {
    install({ fields: required("contact") });
    await refused(args(), "cannot be created");
  });

  it.each(["admin-password", "file"])("a required %s field still refuses the create", async (key) => {
    install({ fields: required(key) });
    await refused(args(), "cannot be created");
  });
});

describe("Password fields", () => {
  it("are warned about in the preview, card and result", async () => {
    install();
    const p = await preview(args());
    expect(p.warnings.join(" ")).toMatch(/"admin-password".*will be left empty.*by hand in IT Glue/);
    expect(p.warnings.join(" ")).toContain("Never put a password or key in any other field");
    expect(p._card.warnings.join(" ")).toContain("admin-password");
    const r = JSON.parse((await go(args(), p.preview_token)).text);
    expect(r.warnings.join(" ")).toMatch(/"admin-password".*was left empty.*by hand in IT Glue/);
  });

  it("warns on a failed verification too", async () => {
    install({ readBack: { name: "Other" } });
    const r = await go(args(), (await preview(args())).preview_token);
    expect(r.text).toContain("CREATED BUT VERIFICATION FAILED");
    expect(r.text).toContain("was left empty");
  });

  it("are never accepted and the value is never echoed", async () => {
    install();
    const text = await refused(args({ traits: { name: "Main", "admin-password": "hunter2-made-up" } }), "never");
    expect(text).not.toContain("hunter2-made-up");
    const viaLinks = await call(args({ links: { "admin-password": ["hunter2-made-up"] } }));
    expect(viaLinks.error).toBe(true);
    expect(viaLinks.text).not.toContain("hunter2-made-up");
  });
});

describe("titles made of several fields", () => {
  const MULTI: F[] = [
    { key: "name", kind: "Text", required: true, title: true },
    { key: "site", kind: "Text", title: true },
    { key: "servers", kind: "Tag", title: true, tagType: "Configurations" },
  ];
  const existing = [{ id: "700", attributes: { traits: { name: "Main", site: "North" } } }];

  it("compares every supplied text title field and warns about the rest", async () => {
    install({ fields: MULTI, existing });
    const p = await preview(args({ traits: { name: "Main", site: "north " }, links: { servers: [3] } }));
    expect(p.duplicateCheck.matchingIds).toEqual(["700"]);
    expect(p.warnings.join(" ")).toContain('"servers"');
    expect(p.warnings.join(" ")).toContain("not compared");
    expect(p._card.warnings.join(" ")).toContain("not compared");
    const other = await preview(args({ traits: { name: "Main", site: "South" } }));
    expect(other.duplicateCheck.matchingIds).toEqual([]);
  });

  it("warns when a title field is not supplied", async () => {
    install({ fields: MULTI, existing });
    const p = await preview(args());
    expect(p.duplicateCheck.matchingIds).toEqual(["700"]);
    expect(p.warnings.join(" ")).toContain('"site"');
  });

  it("warns, without refusing, about a record that matches except for a blank title field", async () => {
    install({
      fields: MULTI,
      existing: [
        { id: "701", attributes: { traits: { name: " main" } } },
        { id: "702", attributes: { traits: { name: "Main", site: " " } } },
        { id: "703", attributes: { traits: { name: "Main", site: "South" } } },
        { id: "704", attributes: { traits: { name: "Other" } } },
        { id: "705", attributes: { traits: {} } },
      ],
    });
    const a = args({ traits: { name: "Main", site: "North" } });
    const p = await preview(a);
    expect(p.duplicateCheck.matchingIds).toEqual([]);
    expect(p.duplicateCheck.possibleIds).toEqual(["701", "702"]);
    expect(p.warnings.join(" ")).toContain("may be the same record (ids 701, 702)");
    expect(p._card.warnings.join(" ")).toContain("may be the same record");
    const r = await go(a, p.preview_token);
    expect(r.error).toBe(false);
    expect(posts()).toHaveLength(1);
  });

  it("still refuses a full match when a near match exists too", async () => {
    install({ fields: MULTI, existing: [...existing, { id: "701", attributes: { traits: { name: "Main" } } }] });
    const a = args({ traits: { name: "Main", site: "North" } });
    const p = await preview(a);
    expect(p.duplicateCheck).toMatchObject({ matchingIds: ["700"], possibleIds: ["701"] });
    const r = await go(a, p.preview_token);
    expect(r.error).toBe(true);
    expect(posts()).toHaveLength(0);
  });

  it("warns when no title field can be compared", async () => {
    install({ fields: [{ key: "name", kind: "Text" }, MULTI[2]] });
    const p = await preview(args({ links: { servers: [3] } }));
    expect(p.duplicateCheck.checked).toBe(false);
    expect(p.warnings.join(" ")).toContain("no duplicate check");
  });
});

describe("an unclear create", () => {
  it.each([
    ["a timeout", () => Promise.reject(new Error("The operation was aborted due to timeout"))],
    ["a 500", () => resp({ errors: [{ title: "Boom" }] }, 500)],
    ["a 422", () => resp({ errors: [{ title: "Bad" }] }, 422)],
    ["an unparseable reply", () => Promise.resolve({ ok: true, status: 201, json: () => Promise.reject(new SyntaxError("Unexpected token <")), text: () => Promise.resolve("<html>") })],
    ["a reply with no data", () => resp({})],
    ["a reply with no id", () => resp({ data: { type: "flexible-assets", attributes: {} } })],
  ])("says to search first after %s, and never retries", async (_n, post) => {
    install({ post });
    const a = args({ links: { servers: [3] } });
    const token = (await preview(a)).preview_token;
    const r = await go(a, token);
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/search.*before retrying/i);
    expect(posts()).toHaveLength(1);
    expect((await go(a, token)).text).toContain("already been used");
    expect(posts()).toHaveLength(1);
  });
});
