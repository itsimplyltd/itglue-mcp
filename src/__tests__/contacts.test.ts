/** list_contacts. All ids and names are made up; fetch is stubbed. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../index";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { unwrapUntrusted } from "./unwrap.js";

const ORG = 55;
const resp = (body: unknown, status = 200) =>
  Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });
const contact = (id: number, name: string, extra: Record<string, unknown> = {}) => ({
  id: String(id), type: "contacts",
  attributes: {
    "organization-id": ORG, name, title: "Manager", "contact-type-name": "Approver", "location-name": "Head Office", restricted: false,
    notes: "NOTE-SECRET", "contact-emails": [{ value: "x@secret.example" }], "contact-phones": [{ value: "555-SECRET" }], ...extra,
  },
});
const pages = (...bodies: unknown[]) => mockFetch.mockImplementation(() => resp(bodies.length > 1 ? bodies.shift() : bodies[0]));

async function list(args: Record<string, unknown>) {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "contacts-test", version: "1.0.0" });
  await client.connect(ct);
  const r = (await client.callTool({ name: "list_contacts", arguments: args })) as { isError?: boolean; content?: Array<{ text?: string }> };
  const raw = r.content?.[0]?.text ?? "";
  return { error: r.isError === true, raw, text: unwrapUntrusted(raw), json: () => JSON.parse(unwrapUntrusted(raw)) };
}
beforeEach(() => { mockFetch.mockReset(); });

describe("list_contacts", () => {
  it("lists one organisation's contacts by name, without emails, phones or notes, marked as untrusted", async () => {
    pages({ data: [contact(2, "Pat B"), contact(1, "Jo A", { title: null })] });
    const r = await list({ organization_id: ORG });
    expect(r.json().contacts).toEqual([
      { id: "1", name: "Jo A", title: null, contact_type: "Approver", location: "Head Office", url: null },
      { id: "2", name: "Pat B", title: "Manager", contact_type: "Approver", location: "Head Office", url: null },
    ]);
    expect(r.raw).not.toMatch(/SECRET|secret\.example/);
    expect(r.raw).toContain("<itglue-data>");
    expect(mockFetch.mock.calls[0][0]).toContain(`/organizations/${ORG}/relationships/contacts`);
  });

  it("matches part of a name in any case, and falls back to first and last name", async () => {
    pages({ data: [contact(1, "Jo Able"), contact(2, "", { "first-name": "Joan", "last-name": "Baker" }), contact(3, "Pat")] });
    expect((await list({ organization_id: ORG, name: " JO" })).json().contacts.map((c: { name: string }) => c.name)).toEqual(["Jo Able", "Joan Baker"]);
  });

  it("reads every page", async () => {
    pages({ data: [contact(1, "A")], meta: { "next-page": 2 } }, { data: [contact(2, "B")], meta: { "next-page": null } });
    expect((await list({ organization_id: ORG })).json().count).toBe(2);
  });

  it("asks for the next page when a full page names none", async () => {
    pages({ data: Array.from({ length: 1000 }, (_, i) => contact(i + 1, "A")), meta: {} }, { data: [contact(1001, "B")], meta: {} });
    expect((await list({ organization_id: ORG })).json().count).toBe(1001);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("fails rather than return part of a list", async () => {
    pages({ data: [contact(1, "A")], meta: { "next-page": 2 } });
    const r = await list({ organization_id: ORG });
    expect(r.error).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(10);
  });

  it("hides restricted contacts, drops other organisations' rows, and says how many", async () => {
    pages({ data: [contact(1, "Shown"), contact(2, "Hidden", { restricted: true }), contact(3, "Other", { "organization-id": 56 }), contact(4, "Orphan", { "organization-id": null })] });
    const r = await list({ organization_id: ORG });
    expect(r.json()).toMatchObject({ count: 1, _hidden_restricted: 1, _dropped_rows: 2 });
    expect(r.json().warning).toContain("INCOMPLETE");
    expect(r.raw).not.toMatch(/Hidden|Other"|Orphan/);
  });

  it("reports which flags IT Glue returned", async () => {
    pages({ data: [contact(1, "A", { archived: true }), contact(2, "B", { restricted: undefined })] });
    const body = (await list({ organization_id: ORG })).json();
    expect(body.flags_reported).toEqual({ of: 2, restricted: 1, archived: 1 });
    expect(body.contacts[0].archived).toBe(true);
    expect(body.contacts[1]).not.toHaveProperty("archived");
  });

  it.each([["", undefined], ["abc", undefined], ["1/../2", undefined], [0, undefined], [undefined, undefined], [ORG, 5]])(
    "refuses organization_id %j with name %j before any request", async (organization_id, name) => {
      expect((await list({ organization_id, name })).error).toBe(true);
      expect(mockFetch).not.toHaveBeenCalled();
    });
});
