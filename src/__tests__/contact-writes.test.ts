/** create_contact and update_contact. All ids, names, addresses and numbers are made up; fetch is stubbed. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../index";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { unwrapUntrusted } from "./unwrap.js";

const ORG = 55;
const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-01T00:01:00.000Z";
type Attrs = Record<string, unknown>;

const email = (value: string, extra: Attrs = {}) => ({ value, "label-name": "Work", primary: true, ...extra });
const base: Attrs = {
  "organization-id": ORG, "organization-name": "Test Org", name: "Jo Able", "first-name": "Jo", "last-name": "Able", title: "Manager",
  "contact-type-id": 7, "contact-type-name": "Approver", "location-id": null, important: false, notes: null, restricted: false, "updated-at": T0,
  "contact-emails": [email("jo@example.com")], "contact-phones": [],
};

interface World {
  contact?: Attrs;
  contacts?: Attrs[];
  /** What the contact holds after a write; default is what was sent, merged in. */
  stored?: (sent: Attrs) => Attrs;
  refuse?: number;
  location?: Attrs | null;
  org?: Attrs;
  contactsStatus?: number;
}

let sent: { method: string; path: string; attributes: Attrs }[];

function install(w: World = {}) {
  let contact: Attrs = { ...base, ...w.contact };
  sent = [];
  mockFetch.mockImplementation((url: string, init?: RequestInit) => {
    const path = decodeURIComponent(new URL(String(url)).pathname);
    const reply = (body: unknown, status = 200) =>
      Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });
    const one = (type: string, id: string, attributes: Attrs) => reply({ data: { id, type, attributes } });
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      const attributes = JSON.parse(String(init?.body)).data.attributes as Attrs;
      sent.push({ method, path, attributes });
      if (w.refuse) return reply({ errors: [{ title: "Unprocessable", detail: "synced" }] }, w.refuse);
      const start: Attrs = method === "POST" ? { "organization-id": ORG, restricted: false } : contact;
      contact = { ...start, ...(w.stored ? w.stored(attributes) : attributes), "updated-at": T1 };
      return one("contacts", "9", contact);
    }
    if (path === `/organizations/${ORG}`) return one("organizations", String(ORG), w.org ?? { name: "Test Org" });
    if (path === `/organizations/${ORG}/relationships/contacts`) {
      return reply({ data: (w.contacts ?? []).map((a, i) => ({ id: String(100 + i), type: "contacts", attributes: { ...base, ...a } })) }, w.contactsStatus ?? 200);
    }
    if (path === "/contact_types") return reply({ data: [{ id: "7", type: "contact-types", attributes: { name: "Approver" } }, { id: "8", type: "contact-types", attributes: { name: "End User" } }] });
    if (path === "/contacts/9") return one("contacts", "9", contact);
    if (path === "/locations/5" && w.location !== null) return one("locations", "5", { "organization-id": ORG, name: "Head Office", ...w.location });
    return reply({ errors: [{ title: "Not found" }] }, 404);
  });
}

async function call(name: string, args: Attrs) {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "contact-writes-test", version: "1.0.0" });
  await client.connect(ct);
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content?: Array<{ text?: string }> };
  const raw = r.content?.[0]?.text ?? "";
  const text = unwrapUntrusted(raw);
  return { error: r.isError === true, raw, text, json: () => JSON.parse(text.slice(text.startsWith("{") ? 0 : text.indexOf("\n{") + 1)) };
}
const change = (r: { json: () => { _card: { changes: { field: string; before: unknown; after: unknown }[] } } }, field: string) =>
  r.json()._card.changes.find((c) => c.field === field);

const NEW = { organization_id: ORG, first_name: "Pat", last_name: "Baker" };
async function create(args: Attrs) {
  const preview = await call("create_contact", args);
  expect(preview.error, preview.text).toBe(false);
  return { preview, result: await call("create_contact", preview.json()._card.confirmArgs) };
}
/** The version stamp a preview of these arguments returns. */
const stampOf = async (args: Attrs): Promise<string> => {
  const preview = await call("update_contact", { id: 9, ...args });
  return preview.error ? "the preview was refused" : preview.json().updated_at;
};
const GO = { confirm: true, expected_updated_at: "from a preview" };
const update = async (args: Attrs) => {
  const { confirm: _confirm, expected_updated_at: expected, ...rest } = args;
  return call("update_contact", { id: 9, ...args, ...(expected === GO.expected_updated_at ? { expected_updated_at: await stampOf(rest) } : {}) });
};

beforeEach(() => { mockFetch.mockReset(); install(); });

describe("create_contact", () => {
  it("previews without writing, naming the organisation", async () => {
    const r = await call("create_contact", NEW);
    expect(sent).toEqual([]);
    expect(r.raw).toContain("<itglue-data>");
    expect(r.json()).toMatchObject({ preview: true, written: false, organization_name: "Test Org" });
    expect(r.json()._card).toMatchObject({ tool: "create_contact", action: "create", recordName: "Pat Baker", warnings: [] });
  });

  it("creates with every field, sends IT Glue's names, and verifies", async () => {
    const { preview, result } = await create({
      ...NEW, title: "Clerk", contact_type: "end user", location_id: 5, important: true, notes: "n",
      emails: [{ value: "pat@example.com", primary: true }],
      phones: [{ value: "+64 3 555 0100", label: "Work", extension: "12" }, { value: "03 555 0101", type: "fax" }],
    });
    expect(change(preview, "contact_type_name")?.after).toBe("End User");
    expect(change(preview, "location_id")?.after).toBe("Head Office (id 5)");
    expect(change(preview, "contact_phones")?.after).toBe("+64 3 555 0100 ext 12 (Work, primary); 03 555 0101 (Work, fax)");
    expect(sent).toEqual([{
      method: "POST", path: `/organizations/${ORG}/relationships/contacts`,
      attributes: {
        "first-name": "Pat", "last-name": "Baker", title: "Clerk", notes: "n", important: true, "contact-type-id": 8, "location-id": 5,
        "contact-emails": [{ value: "pat@example.com", "label-name": "Work", primary: true }],
        "contact-phones": [
          { value: "+64 3 555 0100", "label-name": "Work", primary: true, "label-type": "phone", extension: "12" },
          { value: "03 555 0101", "label-name": "Work", primary: false, "label-type": "fax" },
        ],
      },
    }]);
    expect(result.json()).toMatchObject({ written: true, id: "9", verification: { verified: true } });
  });

  it("fails verification when the new contact reports another organisation", async () => {
    install({ stored: (a) => ({ ...a, "organization-id": 56 }) });
    const { result } = await create(NEW);
    expect(result.error).toBe(true);
    expect(result.text).toContain("does not report this organisation");
  });

  it("warns when the new contact has an email or phone, and only then", async () => {
    const warned = async (extra: Attrs) => (await call("create_contact", { ...NEW, ...extra })).json()._card.warnings.join(" ").includes("confirmed them with the client");
    expect(await warned({ emails: [{ value: "pat@example.com" }] })).toBe(true);
    expect(await warned({ phones: [{ value: "03 555 0100" }] })).toBe(true);
    expect(await warned({ emails: [], title: "Director" })).toBe(false);
  });

  it("needs the token of an identical preview, once", async () => {
    expect((await call("create_contact", { ...NEW, confirm: true })).text).toContain("preview_token");
    const token = (await call("create_contact", NEW)).json().preview_token;
    expect((await call("create_contact", { ...NEW, last_name: "Other", confirm: true, preview_token: token })).error).toBe(true);
    expect(sent).toEqual([]);
    expect((await call("create_contact", { ...NEW, confirm: true, preview_token: token })).error).toBe(false);
    expect((await call("create_contact", { ...NEW, confirm: true, preview_token: token })).error).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("warns about the same name or email address, without naming restricted contacts", async () => {
    install({ contacts: [{ name: "pat baker" }, { name: "Someone", "contact-emails": [email("PAT@example.com")] }, { name: "Hidden Pat", restricted: true }] });
    const r = await call("create_contact", { ...NEW, emails: [{ value: "pat@example.com" }] });
    expect(r.json()._card.warnings.join(" ")).toMatch(/2 contact\(s\).*ids 100, 101.*Restricted contacts were not compared/);
    expect(r.raw).not.toContain("Hidden Pat");
  });

  it("warns when the organisation's contacts look synced, and when the duplicate check fails", async () => {
    install({ contacts: [{ "psa-integration": "enabled" }] });
    expect((await call("create_contact", NEW)).json()._card.warnings.join(" ")).toContain("synced from another system");
    install({ contactsStatus: 500 });
    expect((await call("create_contact", NEW)).json()._card.warnings).toEqual(["The duplicate check could not be run."]);
  });

  it("refuses an organisation that cannot be read or is restricted", async () => {
    expect((await call("create_contact", { ...NEW, organization_id: 56 })).text).toContain("could not be read");
    install({ org: { name: "Secret Org", restricted: true } });
    const r = await call("create_contact", NEW);
    expect(r.error).toBe(true);
    expect(r.raw).not.toContain("Secret Org");
  });
});

describe("update_contact", () => {
  it("previews only what differs and sends only that", async () => {
    const p = await update({ first_name: "Jo", title: "Director" });
    expect(sent).toEqual([]);
    expect(p.json()._card.changes).toEqual([{ field: "title", label: "title", before: "Manager", after: "Director" }]);
    const r = await update({ first_name: "Jo", title: "Director", ...GO });
    expect(sent).toEqual([{ method: "PATCH", path: "/contacts/9", attributes: { title: "Director" } }]);
    expect(r.json()).toMatchObject({ written: true, record: "Jo Able", updated_at: expect.stringMatching(/^sha256:/), verification: { verified: true } });
  });

  it("refuses a confirm when only the emails or phones changed since the preview, though updated-at did not move", async () => {
    const entry = (value: string) => ({ value, "label-name": "Work", "label-type": "phone", primary: true });
    const args = { phones: [{ value: "03 555 0100" }] };
    const expected_updated_at = await stampOf(args);
    expect(expected_updated_at).toMatch(/^sha256:/);
    for (const contact of [{ "contact-phones": [entry("035550199")] }, { "contact-emails": [entry("newer@example.com")] }]) {
      install({ contact });
      expect((await update({ ...args, confirm: true, expected_updated_at })).text).toContain("re-run the preview");
      expect(sent).toEqual([]);
    }
    install();
    expect((await update({ ...args, confirm: true, expected_updated_at })).json().verification.verified).toBe(true);
  });

  it("does not take the plain updated-at in place of the stamp", async () => {
    expect((await update({ title: "x", confirm: true, expected_updated_at: T0 })).text).toContain("re-run the preview");
    expect(sent).toEqual([]);
  });

  it("does not treat short numbers as equal because of a leading 0", async () => {
    install({ stored: () => ({ "contact-phones": [{ value: "111222", "label-name": "Work", "label-type": "phone", primary: true }] }) });
    expect((await update({ phones: [{ value: "0111222" }], ...GO })).text).toContain("VERIFICATION FAILED");
  });

  it("needs a current expected_updated_at", async () => {
    expect((await update({ title: "x", confirm: true })).text).toContain("expected_updated_at");
    expect((await update({ title: "x", confirm: true, expected_updated_at: T1 })).text).toContain("re-run the preview");
    expect((await update({ title: "Manager", ...GO })).text).toContain("nothing would change");
    expect(sent).toEqual([]);
  });

  it("replaces the whole email list, says so, and shows what is removed", async () => {
    const args = { emails: [{ value: "new@example.com", label: "Home" }] };
    const p = await update(args);
    expect(change(p, "contact_emails")).toMatchObject({ before: "jo@example.com (Work, primary)", after: "new@example.com (Home, primary)" });
    expect(p.json()._card.warnings.join(" ")).toContain("whole emails list is replaced");
    expect((await update({ ...args, ...GO })).json().verification.verified).toBe(true);
  });

  it("fails verification when IT Glue merges the list instead of replacing it", async () => {
    install({ stored: (a) => ({ ...a, "contact-emails": [email("jo@example.com"), ...(a["contact-emails"] as Attrs[])] }) });
    const r = await update({ emails: [{ value: "new@example.com" }], ...GO });
    expect(r.error).toBe(true);
    expect(r.text).toContain("VERIFICATION FAILED");
  });

  it("sees a change of only fax or primary, and fails when a save does not make it", async () => {
    const phone = (value: string, type: string, primary: boolean) => ({ value, "label-name": "Work", "label-type": type, primary });
    const contact = { "contact-phones": [phone("035550100", "phone", true), phone("035550101", "phone", false)] };
    const a = { value: "03 555 0100" }, b = { value: "03 555 0101" };
    install({ contact });
    expect((await update({ phones: [a, b] })).json()._card.warnings).toContain("Nothing would change.");
    for (const phones of [[{ ...a, type: "fax" }, b], [a, { ...b, primary: true }]]) {
      install({ contact });
      expect(change(await update({ phones }), "contact_phones")).toBeDefined();
      expect((await update({ phones, ...GO })).json().verification.verified).toBe(true);
      install({ contact, stored: () => contact });
      expect((await update({ phones, ...GO })).text).toContain("VERIFICATION FAILED");
    }
  });

  it("accepts a saved number whose 0 became +64, but previews that as a change and refuses a different number", async () => {
    const saved = (value: string) => () => ({ "contact-phones": [{ value, "label-name": "Work", "label-type": "phone", primary: true }] });
    const phones = [{ value: "03 555 0100" }];
    install({ stored: saved("6435550100") });
    expect((await update({ phones, ...GO })).json().verification.verified).toBe(true);
    install({ contact: saved("6435550100")() });
    expect(change(await update({ phones }), "contact_phones")).toBeDefined();
    install({ stored: saved("6445550100") });
    expect((await update({ phones, ...GO })).text).toContain("VERIFICATION FAILED");
  });

  it("warns before details used to check who is asking are changed, and only then", async () => {
    for (const args of [{ emails: [] }, { phones: [{ value: "03 555 0100" }] }, { contact_type: "End User" }]) {
      expect((await update(args)).json()._card.warnings.join(" ")).toContain("confirmed them with the client");
    }
    expect((await update({ title: "Director", contact_type: "Approver" })).json()._card.warnings).toEqual([]);
  });

  it("empties a list, and accepts IT Glue's own spacing and case", async () => {
    expect((await update({ emails: [], ...GO })).json().verification.verified).toBe(true);
    expect(sent[0].attributes).toEqual({ "contact-emails": [] });
    install({ stored: () => ({ "contact-phones": [{ value: "035550100", "label-name": "Work", "label-type": "phone", extension: null, primary: true }] }) });
    expect((await update({ phones: [{ value: "03 555-0100" }], ...GO })).json().verification.verified).toBe(true);
  });

  it("warns that a synced contact may be refused, and reports IT Glue's refusal", async () => {
    install({ contact: { "has-sync-data": true }, refuse: 422 });
    expect((await update({ title: "x" })).json()._card.warnings.join(" ")).toContain("change it there instead");
    const r = await update({ title: "x", ...GO });
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/422.*unchanged, so nothing was written/s);
  });

  it.each([[true, "restricted"], [undefined, "did not say whether"]])("refuses a contact whose restricted flag is %j", async (restricted, why) => {
    install({ contact: { restricted, name: "Hidden Name" } });
    const r = await update({ title: "x", ...GO });
    expect(r.error).toBe(true);
    expect(r.text).toContain(why);
    expect(r.raw).not.toContain("Hidden Name");
    expect(sent).toEqual([]);
  });

  it("gives one answer for a location that is missing, restricted or another organisation's", async () => {
    const texts: string[] = [];
    for (const location of [null, { restricted: true }, { "organization-id": 56 }]) {
      install({ location });
      texts.push((await update({ location_id: 5 })).text);
    }
    expect(new Set(texts).size).toBe(1);
    expect(texts[0]).toContain("could not be read, or does not belong");
  });

  it("lists the contact types when the name is not one", async () => {
    expect((await update({ contact_type: "Boss" })).text).toContain("Approver, End User");
  });
});

describe("arguments that are refused before anything is written", () => {
  const phone = { value: "03 555 0100" };
  it.each<[string, Attrs]>([
    ["restricted", { restricted: false }],
    ["organization_id", { organization_id: 56 }],
    ["password", { title: "x", password: "x" }],
    ["at least one field", {}],
    ["title must be text", { title: 5 }],
    ["cannot be blank", { first_name: " " }],
    ["important must be", { important: "yes" }],
    ["must be a list", { emails: "a@example.com" }],
    ["valid email", { emails: [{ value: "not an address" }] }],
    ["may hold only", { emails: [{ value: "a@example.com", extension: "1" }] }],
    ["more than once", { emails: [{ value: "a@example.com" }, { value: "A@example.com" }] }],
    ["can be primary", { phones: [{ ...phone, primary: true }, { value: "03 555 0101", primary: true }] }],
    ["valid phone", { phones: [{ value: "call me" }] }],
    ["digits only", { phones: [{ ...phone, extension: "x1" }] }],
    ["phone or fax", { phones: [{ ...phone, type: "mobile" }] }],
    ["at most 10", { phones: Array.from({ length: 11 }, (_, i) => ({ value: `03 555 01${10 + i}` })) }],
    ["location_id must be", { location_id: "1/../2" }],
  ])("%s", async (why, args) => {
    const r = await update({ ...args, ...GO });
    expect(r.error).toBe(true);
    expect(r.text).toContain(why);
    expect(sent).toEqual([]);
  });

  it("create_contact refuses restricted, a missing first name and a bad organisation", async () => {
    for (const args of [{ ...NEW, restricted: true }, { organization_id: ORG }, { ...NEW, organization_id: "1/../2" }]) {
      expect((await call("create_contact", args)).error).toBe(true);
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
