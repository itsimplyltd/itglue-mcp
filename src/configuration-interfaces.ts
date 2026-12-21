/**
 * create_configuration_interface: preview-first creation of a network interface on an
 * existing configuration.
 *
 *  - Behind the same kill switch as the other configuration writes (ITGLUE_CONFIG_WRITE_ENABLED).
 *  - Works on synced configurations too: interfaces are not part of the Datto RMM / Autotask
 *    field ownership that update_configuration enforces, so no sync block is applied here.
 *  - Refuses restricted, archived and unreadable configurations before any write (also on confirm).
 *
 * IT Glue API (https://api.itglue.com/developer/, "Configuration Interfaces"):
 * POST /configurations/{configuration_id}/relationships/configuration_interfaces with
 * attributes name, ip_address, mac_address, primary, notes. The documented attribute list has
 * no port field, so none is offered.
 */
import { isIP } from "node:net";
import { fail, type RawResource, type ToolResult } from "./flexible-asset-update.js";
import { CONFIG_WRITE_ENV, configWriteEnabled } from "./configuration-update.js";
import { posInt, res, runCreate, type WriteClient } from "./guarded-writes.js";
import { rawDocIsRestricted, RESTRICTED_MESSAGE } from "./restricted.js";
import { change } from "./write-card.js";
import { describeReadFailure } from "./http-error.js";

type Args = Record<string, unknown>;

export const CONFIGURATION_INTERFACE_KEYS = ["configuration_id", "name", "ip_address", "mac_address", "primary", "notes", "confirm", "preview_token"] as const;
const CONTROL_KEYS = ["confirm", "preview_token"];
const ATTRIBUTE_KEYS = ["name", "ip_address", "mac_address", "primary", "notes"];

/** Normalises a MAC (colon, hyphen, dotted or bare hex) to colon-separated uppercase, or null when invalid. */
export function normaliseMac(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  const ok = /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(s) || /^([0-9a-f]{4}\.){2}[0-9a-f]{4}$/i.test(s) || /^[0-9a-f]{12}$/i.test(s);
  if (!ok) return null;
  const hex = s.replace(/[^0-9a-f]/gi, "").toUpperCase();
  return hex.match(/.{2}/g)!.join(":");
}

export const normIp = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");
export const normMacLoose = (v: unknown) => normaliseMac(v) ?? (typeof v === "string" ? v.trim().toUpperCase() : "");
export const isTrue = (v: unknown) => v === true || v === "true" || v === 1;

export async function createConfigurationInterface(
  client: WriteClient,
  args: Args | undefined,
  enabledEnv: string | undefined,
  tokenSecret?: string,
  now: () => number = Date.now
): Promise<ToolResult> {
  if (!configWriteEnabled(enabledEnv)) {
    return fail(`create_configuration_interface is disabled on this server (${CONFIG_WRITE_ENV} is not set to true). Nothing was written.`);
  }
  const a = args ?? {};
  const cid = posInt(a["configuration_id"]);
  if (!cid) return fail("configuration_id must be a positive integer");

  const attributes: Args = {};
  for (const [k, v] of Object.entries(a)) {
    if (k === "configuration_id" || CONTROL_KEYS.includes(k)) continue;
    if (!ATTRIBUTE_KEYS.includes(k)) {
      return fail(`"${k}" is not a field this tool can set. Settable: ${ATTRIBUTE_KEYS.join(", ")}. Nothing was written.`);
    }
    if (v === undefined || v === null) continue;
    if (k === "primary") {
      if (typeof v !== "boolean") return fail('"primary" must be true or false. Nothing was written.');
      attributes[k] = v;
    } else if (k === "ip_address") {
      if (typeof v !== "string" || isIP(v.trim()) === 0) return fail('"ip_address" must be a valid IPv4 or IPv6 address. Nothing was written.');
      attributes[k] = v.trim();
    } else if (k === "mac_address") {
      const m = normaliseMac(v);
      if (!m) return fail('"mac_address" must be a valid MAC address (for example 00:11:22:AA:BB:CC). Nothing was written.');
      attributes[k] = m;
    } else {
      if (typeof v !== "string") return fail(`"${k}" must be a string. Nothing was written.`);
      if (k === "name" && v.trim() === "") return fail('"name" must be a non-empty string. Nothing was written.');
      attributes[k] = v;
    }
  }
  if (attributes["name"] === undefined && attributes["ip_address"] === undefined && attributes["mac_address"] === undefined) {
    return fail("provide at least one of name, ip_address or mac_address");
  }

  // Every check below fails closed and runs before any write (also on confirm).
  let cfg: RawResource | undefined;
  try {
    const doc = await client.getRaw(`/configurations/${cid}`);
    if (rawDocIsRestricted(doc)) return fail(RESTRICTED_MESSAGE + " Nothing was written.");
    cfg = res(doc);
  } catch (e) {
    return fail(`Configuration ${cid} could not be read (${describeReadFailure(e)}), so it cannot be checked for restrictions. Nothing was written.`);
  }
  if (!cfg) return fail(`Configuration ${cid} could not be read. Nothing was written.`);
  if (cfg.attributes?.["archived"] === true) return fail(`Configuration ${cid} is archived; unarchive it before adding an interface. Nothing was written.`);
  const cfgName = typeof cfg.attributes?.["name"] === "string" ? (cfg.attributes["name"] as string) : null;
  const orgId = cfg.attributes?.["organization-id"];
  const orgName = cfg.attributes?.["organization-name"];

  const warnings: string[] = [];
  const listPath = `/configurations/${cid}/relationships/configuration_interfaces`;
  try {
    const doc = await client.getRaw(listPath, { "page[size]": 1000 });
    const existing = (Array.isArray(doc.data) ? doc.data : doc.data ? [doc.data] : []) as RawResource[];
    const ip = attributes["ip_address"] !== undefined ? normIp(attributes["ip_address"]) : null;
    const mac = attributes["mac_address"] !== undefined ? normMacLoose(attributes["mac_address"]) : null;
    const dupIp = ip ? existing.filter((r) => normIp(r.attributes?.["ip-address"]) === ip) : [];
    const dupMac = mac ? existing.filter((r) => normMacLoose(r.attributes?.["mac-address"]) === mac) : [];
    if (dupIp.length > 0) warnings.push(`An interface with ip_address ${String(attributes["ip_address"])} already exists on this configuration (id ${dupIp.map((r) => String(r.id)).join(", ")}).`);
    if (dupMac.length > 0) warnings.push(`An interface with mac_address ${String(attributes["mac_address"])} already exists on this configuration (id ${dupMac.map((r) => String(r.id)).join(", ")}).`);
    if (attributes["primary"] === true) {
      const prim = existing.filter((r) => isTrue(r.attributes?.["primary"]));
      if (prim.length > 0) warnings.push(`Another interface is already primary on this configuration (id ${prim.map((r) => String(r.id)).join(", ")}).`);
    }
  } catch (e) {
    warnings.push(`The existing interfaces could not be read (${describeReadFailure(e)}), so duplicate and primary checks were not run.`);
  }

  const changes = [
    change("configuration", null, `${cfgName ?? `Configuration ${cid}`} (${cid})`, "configuration"),
    ...(orgName !== undefined && orgName !== null && String(orgName) !== ""
      ? [change("organization", null, `${String(orgName)}${orgId !== undefined && orgId !== null ? ` (${String(orgId)})` : ""}`, "organization")]
      : []),
    ...Object.entries(attributes).map(([k, v]) => change(k, null, v)),
  ];
  const recordName = String(attributes["name"] ?? attributes["ip_address"] ?? attributes["mac_address"]);

  return runCreate({
    tool: "create_configuration_interface", args: a, entityType: "configuration interface", recordName, changes, warnings,
    fields: { configuration_id: cid, attributes }, tokenSecret, now,
    create: async () => {
      const created = await client.post<{ id?: string | number }>(listPath, {
        data: { type: "configuration_interfaces", attributes },
      });
      const id = created?.id !== undefined ? String(created.id) : null;
      return {
        id,
        fields: { configuration_interface: created },
        verify: async () => {
          if (!id) return ["IT Glue returned no id for the new interface"];
          const r = res(await client.getRaw(`${listPath}/${id}`));
          if (!r) return [`interface ${id} could not be read back`];
          const diffs: string[] = [];
          for (const [k, v] of Object.entries(attributes)) {
            const got = r.attributes?.[k.replace(/_/g, "-")];
            const same =
              k === "mac_address" ? normMacLoose(got) === normMacLoose(v)
              : k === "ip_address" ? normIp(got) === normIp(v)
              : k === "primary" ? isTrue(got) === v
              : String(got ?? "") === String(v);
            if (!same) diffs.push(`${k}: expected ${JSON.stringify(v)} but found ${JSON.stringify(got ?? null)}`);
          }
          return diffs;
        },
      };
    },
  });
}
