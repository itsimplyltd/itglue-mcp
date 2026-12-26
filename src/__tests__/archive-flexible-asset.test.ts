/**
 * Tests for archive_flexible_asset and unarchive_flexible_asset. All ids and values are made up;
 * fetch is stubbed, the real IT Glue API is never contacted.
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
const ORG = "55";
const T1 = "2026-01-01T00:00:00.000Z";
const T2 = "2026-01-02T00:00:00.000Z";
const ORGS = "ITGLUE_FA_ARCHIVE_ORG_IDS";
const PT = "ITGLUE_FA_PASSWORD_PASSTHROUGH_TYPE_IDS";
const BLOCKED = "ITGLUE_FA_BLOCKED_VALUES";

const FIELDS = [
  { key: "heading", kind: "Header" },
  { key: "title", kind: "Text", required: true },
  { key: "notes", kind: "Textbox" },
  { key: "seats", kind: "Number" },
  { key: "renewal-date", kind: "Date" },
  { key: "status", kind: "Select" },
  { key: "managed", kind: "Checkbox" },
  { key: "contacts", kind: "Tag" },
  { key: "admin-login", kind: "Password" },
  { key: "contract-file", kind: "Upload" },
];

const TRAITS: Record<string, unknown> = {
  title: "Example record",
  notes: "hello",
  seats: "5.0",
  "renewal-date": "2026-06-30",
  status: "Open",
  managed: true,
  contacts: { type: "contacts", values: [{ id: 11, name: "A" }, { id: 12, name: "B" }] },
};
/** What TRAITS must look like in the PATCH. */
const SENT = { ...TRAITS, contacts: [11, 12] };

interface AssetOpts {
  traits?: unknown;
  archived?: unknown;
  updatedAt?: string;
  related?: number;
  attrs?: Record<string, unknown>;
}

function asset(o: AssetOpts = {}) {
  const attributes: Record<string, unknown> = {
    "flexible-asset-type-id": Number(TYPE_ID),
    "organization-id": Number(ORG),
    "organization-name": "Example Org",
    name: "Example record",
    "updated-at": o.updatedAt ?? T1,
    traits: "traits" in o ? o.traits : TRAITS,
    archived: "archived" in o ? o.archived : false,
    ...(o.attrs ?? {}),
  };
  return {
    data: { id: ASSET, type: "flexible-assets", attributes, relationships: {} },
    included: Array.from({ length: o.related ?? 1 }, (_, i) => ({ id: `r${i}`, type: "related-items", attributes: {} })),
  };
}

function resp(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

interface Routes {
  before?: unknown;
  /** Served once a PATCH has been sent; defaults to `before` with `archived` flipped. A number is an error status. */
  after?: unknown;
  patchStatus?: number;
  /** Served for the updated-at recheck (the read without include). */
  recheck?: unknown;
}

let patched = false;
function route(r: Routes = {}) {
  patched = false;
  const before = (r.before ?? asset()) as ReturnType<typeof asset>;
  const after = r.after ?? asset({ archived: before.data.attributes.archived !== true, updatedAt: T2 });
  mockFetch.mockImplementation((url: string, opts: RequestInit = {}) => {
    const method = opts.method ?? "GET";
    if (url.includes("/relationships/flexible_asset_fields")) {
      return resp({
        data: FIELDS.map((f, i) => ({
          id: String(i + 1),
          type: "flexible-asset-fields",
          attributes: { "name-key": f.key, kind: f.kind, required: f.required ?? false },
        })),
      });
    }
    if (url.includes("/flexible_asset_types/")) return resp({ data: { id: TYPE_ID, type: "flexible-asset-types", attributes: { name: "Example Type" } } });
    if (method === "PATCH") {
      patched = true;
      return r.patchStatus ? resp({ errors: [{ title: "Unprocessable" }] }, r.patchStatus) : resp(asset());
    }
    if (method === "GET" && url.includes(`/flexible_assets/${ASSET}`)) {
      if (patched) return typeof after === "number" ? resp({}, after) : resp(after);
      if (r.recheck !== undefined && !url.includes("include=")) return resp(r.recheck);
      return resp(before);
    }
    return resp({}, 404);
  });
}

const methods = () => mockFetch.mock.calls.map((c) => (c[1] as RequestInit | undefined)?.method ?? "GET");
const writes = () => mockFetch.mock.calls.filter((c) => ((c[1] as RequestInit | undefined)?.method ?? "GET") !== "GET");
const patchBody = () => JSON.parse(String((writes()[0][1] as RequestInit).body));

async function connect() {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "fa-archive-test", version: "1.0.0" });
  await client.connect(ct);
  return client;
}

async function call(tool: string, args: Record<string, unknown> = {}) {
  const client = await connect();
  const r = (await client.callTool({ name: tool, arguments: { id: ASSET, ...args } })) as {
    isError?: boolean;
    content?: Array<{ text?: string }>;
  };
  const text = unwrapUntrusted(r.content?.[0]?.text ?? "");
  const cut = text.startsWith("{") ? 0 : text.indexOf("\n{") + 1;
  return { error: r.isError === true, text, body: text.startsWith("Error") ? undefined : JSON.parse(text.slice(cut)) };
}

const CONFIRM = { confirm: true, expected_updated_at: T1 };
const originalEnv = process.env;

beforeEach(() => {
  mockFetch.mockReset();
  process.env = { ...originalEnv, ITGLUE_FA_WRITABLE_TYPE_IDS: TYPE_ID, [ORGS]: ORG };
  delete process.env[PT];
  delete process.env[BLOCKED];
});
afterEach(() => {
  // No path, success or refusal, may ever delete.
  expect(methods()).not.toContain("DELETE");
  process.env = originalEnv;
});

describe("tool definitions", () => {
  it.each(["archive", "unarchive"])("%s_flexible_asset takes id, confirm, expected_updated_at and is annotated like the configuration tool", async (verb) => {
    const { tools } = await (await connect()).listTools();
    const tool = tools.find((t) => t.name === `${verb}_flexible_asset`)!;
    const config = tools.find((t) => t.name === `${verb}_configuration`)!;
    expect(Object.keys(tool.inputSchema.properties!)).toEqual(["id", "confirm", "expected_updated_at"]);
    expect(tool.inputSchema.required).toEqual(["id"]);
    const { title: _a, ...mine } = tool.annotations!;
    const { title: _b, ...theirs } = config.annotations!;
    expect(mine).toEqual(theirs);
    expect(tool._meta).toEqual(config._meta);
    expect(tool.description).toContain("PREVIEW BY DEFAULT");
  });
});

describe.each([
  { tool: "archive_flexible_asset", target: true, verb: "archive" },
  { tool: "unarchive_flexible_asset", target: false, verb: "unarchive" },
])("$tool", ({ tool, target, verb }) => {
  const start = !target;
  const before = (o: AssetOpts = {}) => asset({ archived: start, ...o });
  const after = (o: AssetOpts = {}) => asset({ archived: target, updatedAt: T2, ...o });

  it("previews without writing", async () => {
    route({ before: before() });
    const r = await call(tool);
    expect(r.error).toBe(false);
    expect(writes()).toHaveLength(0);
    expect(r.body).toMatchObject({
      preview: true,
      written: false,
      id: ASSET,
      record: "Example record",
      title: "Example record",
      updated_at: T1,
      archived: start,
      flexibleAssetType: { id: TYPE_ID, name: "Example Type" },
      organization: { id: ORG, name: "Example Org" },
      changes: [],
      summary: `${verb === "archive" ? "Archive" : "Unarchive"} flexible asset "Example record" (Example Type, Example Org) (currently ${start ? "archived" : "not archived"}).`,
    });
    expect(r.body.warnings).toEqual(
      target
        ? ["Archiving hides this record from IT Glue's normal lists but keeps it; unarchive_flexible_asset undoes it.", "Other records may still link to it."]
        : ["Unarchiving returns this record to IT Glue's normal lists. It may duplicate a newer record with the same title; this was not checked."]
    );
    expect(r.body._card).toMatchObject({
      action: verb,
      entityType: "flexible asset",
      recordName: "Example record",
      tool,
      changes: [],
      summary: r.body.summary,
      warnings: r.body.warnings,
      confirmArgs: { id: ASSET, confirm: true, expected_updated_at: T1 },
    });
  });

  it("confirm sends every trait plus archived, then verifies", async () => {
    route({ before: before(), after: after() });
    const r = await call(tool, CONFIRM);
    expect(r.error).toBe(false);
    expect(writes()).toHaveLength(1);
    expect((writes()[0][1] as RequestInit).method).toBe("PATCH");
    expect(String(writes()[0][0])).toMatch(new RegExp(`/flexible_assets/${ASSET}$`));
    expect(patchBody()).toEqual({ data: { type: "flexible-assets", attributes: { traits: SENT, archived: target } } });
    expect(r.body).toMatchObject({ written: true, id: ASSET, archived: target, title: "Example record", verification: { verified: true, differences: [] } });
    expect(r.body._card).toMatchObject({ action: verb, confirmArgs: null, result: { written: true, verified: true } });
  });

  it("passes a password id through on a listed type, and sends an absent checkbox as false", async () => {
    process.env[PT] = TYPE_ID;
    const traits = { title: "Example record", "admin-login": 4321 };
    route({ before: before({ traits }), after: after({ traits: { ...traits, managed: false } }) });
    const r = await call(tool, CONFIRM);
    expect(r.error).toBe(false);
    expect(patchBody().data.attributes).toEqual({ traits: { title: "Example record", managed: false, "admin-login": 4321 }, archived: target });
  });

  it("requires expected_updated_at, before any request", async () => {
    route({ before: before() });
    const r = await call(tool, { confirm: true });
    expect(r.text).toContain("requires expected_updated_at");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses a stale expected_updated_at", async () => {
    route({ before: before() });
    const r = await call(tool, { confirm: true, expected_updated_at: T2 });
    expect(r.text).toContain("not the expected");
    expect(writes()).toHaveLength(0);
  });

  it("refuses a record that changes during the call", async () => {
    route({ before: before(), recheck: before({ updatedAt: T2 }) });
    const r = await call(tool, CONFIRM);
    expect(r.text).toContain("record changed during this operation");
    expect(writes()).toHaveLength(0);
  });

  it("refuses a bad confirm value or id", async () => {
    route({ before: before() });
    expect((await call(tool, { confirm: "yes" })).error).toBe(true);
    expect((await call(tool, { id: "7/8" })).error).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  const refusals: Array<[string, () => void, AssetOpts, string]> = [
    ["the organisation setting is unset", () => delete process.env[ORGS], {}, `${ORGS} is not set`],
    ["the organisation setting is empty", () => (process.env[ORGS] = "  "), {}, `${ORGS} is not set`],
    ["the setting mixes all with ids", () => (process.env[ORGS] = `all,${ORG}`), {}, `${ORGS} on this server is malformed`],
    ["the setting holds a non-id", () => (process.env[ORGS] = `${ORG},abc`), {}, `${ORGS} on this server is malformed`],
    ["the setting says ALL", () => (process.env[ORGS] = "ALL"), {}, `${ORGS} on this server is malformed`],
    ["the setting is only separators", () => (process.env[ORGS] = ","), {}, `${ORGS} on this server is malformed`],
    ["the organisation is not listed", () => (process.env[ORGS] = "56,57"), {}, `organisation ${ORG} is not enabled`],
    ["the organisation is unknown", () => (process.env[ORGS] = "all"), { attrs: { "organization-id": null } }, "which organisation"],
    ["the type is not writable", () => (process.env.ITGLUE_FA_WRITABLE_TYPE_IDS = "901"), {}, "not enabled for writes"],
    ["no type is writable", () => delete process.env.ITGLUE_FA_WRITABLE_TYPE_IDS, {}, "not enabled for writes"],
    ["the record is restricted", () => {}, { attrs: { restricted: true } }, "restricted"],
    ["archived is missing", () => {}, { archived: undefined }, "did not report whether this record is archived"],
    ["archived is a string", () => {}, { archived: "false" }, "did not report whether this record is archived"],
    ["traits are missing", () => {}, { traits: undefined }, "no readable traits"],
    ["a password is held on an unlisted type", () => {}, { traits: { ...TRAITS, "admin-login": 4321 } }, "Password field with a value"],
    ["a password is not a bare id", () => (process.env[PT] = TYPE_ID), { traits: { ...TRAITS, "admin-login": { id: 1 } } }, "not a bare id"],
    ["an upload is held", () => {}, { traits: { ...TRAITS, "contract-file": { url: "x" } } }, "Upload field with a value"],
    ["a tag cannot be read as ids", () => {}, { traits: { ...TRAITS, contacts: { values: [{ name: "A" }] } } }, "cannot be converted to ids"],
    ["a checkbox cannot be read", () => {}, { traits: { ...TRAITS, managed: "Yes" } }, "cannot be read as true or false"],
    ["a trait is not on the type", () => {}, { traits: { ...TRAITS, extra: "x" } }, "not defined by its type"],
    ["a required field is empty", () => {}, { traits: { ...TRAITS, title: "" } }, "would be empty"],
    ["a blocked value is held", () => (process.env[BLOCKED] = `${TYPE_ID}:status=open`), {}, `"status" on this record is "open", a value ${BLOCKED} blocks`],
    ["a blocked number is held", () => (process.env[BLOCKED] = `${TYPE_ID}:seats=5`), {}, `"seats" on this record`],
    ["the blocked setting is malformed", () => (process.env[BLOCKED] = "nonsense"), {}, "cannot be read"],
    ["the blocked setting names an unknown field", () => (process.env[BLOCKED] = `${TYPE_ID}:nope=1`), {}, "not a field of this asset type"],
  ];

  it.each(refusals)("refuses when %s, on preview and confirm", async (_name, setup, opts, message) => {
    setup();
    for (const args of [{}, CONFIRM]) {
      // The central restricted filter has its own wording; all refusals are errors and write nothing.
      route({ before: before(opts) });
      const r = await call(tool, args);
      expect(r.error).toBe(true);
      expect(r.text).toContain(message);
    }
    expect(writes()).toHaveLength(0);
  });

  it("allows any organisation when the setting is all, and ignores another type's blocked value", async () => {
    process.env[ORGS] = "all";
    process.env[BLOCKED] = `901:status=Open;${TYPE_ID}:status=Accepted`;
    route({ before: before() });
    expect((await call(tool)).body.preview).toBe(true);
  });

  it("does nothing when the record is already in that state", async () => {
    for (const args of [{}, CONFIRM]) {
      route({ before: asset({ archived: target }) });
      const r = await call(tool, args);
      expect(r.error).toBe(false);
      expect(r.body.written).toBe(false);
      expect(r.body.note).toBe(
        `This flexible asset is ${target ? "already archived" : "not archived"}, so there is nothing to ${verb}. Nothing was written.`
      );
      expect(r.body._card.confirmArgs).toBeNull();
    }
    expect(writes()).toHaveLength(0);
  });

  it("offers no write when the record reports no updated-at", async () => {
    const doc = before();
    delete doc.data.attributes["updated-at"];
    route({ before: doc });
    expect((await call(tool)).body._card.confirmArgs).toBeNull();
    expect((await call(tool, CONFIRM)).text).toContain("cannot be guarded");
    expect(writes()).toHaveLength(0);
  });

  it.each([
    ["archived did not change", { archived: start }, "archived: expected"],
    ["archived is gone", { archived: undefined }, "archived: expected"],
    ["a trait was lost", { traits: { ...TRAITS, notes: undefined } }, "notes: expected \"hello\" but found null (should be unchanged)"],
    ["a tag link was lost", { traits: { ...TRAITS, contacts: { values: [{ id: 11 }] } } }, "contacts: expected [11,12]"],
    ["a related item was lost", { related: 0 }, "related items count 1 -> 0"],
  ])("reports a verification failure when %s", async (_name, opts, message) => {
    route({ before: before(), after: after(opts as AssetOpts) });
    const r = await call(tool, CONFIRM);
    expect(r.error).toBe(true);
    expect(r.text.startsWith("WRITE APPLIED BUT VERIFICATION FAILED")).toBe(true);
    expect(r.text).toContain(message);
    expect(r.body.verified).toBe(false);
  });

  it.each([
    ["cannot be read", 404],
    ["has become restricted", asset({ attrs: { restricted: true, name: "SECRET-NAME" } })],
  ])("says the outcome is unclear when the record %s after the write", async (_name, afterDoc) => {
    route({ before: before(), after: afterDoc });
    const r = await call(tool, CONFIRM);
    expect(r.error).toBe(true);
    expect(r.text).toContain("WRITE SENT BUT NOT VERIFIED");
    expect(r.text).toContain("do not retry");
    expect(r.text).not.toContain("SECRET-NAME");
    expect(r.body._card.result.verified).toBeNull();
    expect(writes()).toHaveLength(1);
  });

  it("after a refused PATCH, says what the re-read shows", async () => {
    route({ before: before(), after: before(), patchStatus: 422 });
    expect((await call(tool, CONFIRM)).text).toContain("unchanged, so nothing was written");
    route({ before: before(), after: after(), patchStatus: 422 });
    expect((await call(tool, CONFIRM)).text).toContain("POSSIBLY APPLIED");
    route({ before: before(), after: 500, patchStatus: 422 });
    expect((await call(tool, CONFIRM)).text).toContain("outcome is unknown");
    route({ before: before(), patchStatus: 500 });
    expect((await call(tool, CONFIRM)).text).toContain("outcome is unknown");
  });
});
