/**
 * get_flexible_asset_type_fields: read-only description of one flexible asset
 * type's fields, so a caller can build the `traits` for create_flexible_asset /
 * update_flexible_asset. Reads field DEFINITIONS only; never touches records.
 *
 * Like list_flexible_asset_types this returns schema, not instance data, so it
 * is deliberately not wrapped with the untrusted-content markers.
 */
import { linkDecision, type LinkSettings } from "./asset-links.js";
import {
  FA_ALLOWED_KINDS,
  fail,
  ok,
  readFields,
  type RawClient,
  type ToolResult,
} from "./flexible-asset-update.js";

export async function getFlexibleAssetTypeFields(
  client: RawClient,
  args: Record<string, unknown> | undefined,
  linkSettings: LinkSettings
): Promise<ToolResult> {
  const typeStr = String(args?.["flexible_asset_type_id"] ?? "");
  if (!/^[1-9]\d*$/.test(typeStr)) return fail("flexible_asset_type_id must be a positive integer");

  const typeDoc = await client.getRaw(`/flexible_asset_types/${typeStr}`);
  const typeRes = Array.isArray(typeDoc.data) ? typeDoc.data[0] : typeDoc.data;
  const typeName = typeRes?.attributes?.["name"];

  const fields = await readFields(client, typeStr);
  // Field order: IT Glue's "order" attribute when every field has one, else as returned.
  const ordered = fields.every((f) => f.order !== null)
    ? [...fields].sort((a, b) => (a.order as number) - (b.order as number))
    : fields;
  const linkable = (name: string) => {
    const decision = linkDecision(linkSettings, typeStr, fields, name);
    return decision.ok ? { linkable: true } : { linkable: false, linkable_reason: decision.reason };
  };

  return ok({
    flexible_asset_type_id: typeStr,
    name: typeof typeName === "string" ? typeName : null,
    fields: ordered.map((f) => ({
      id: f.id,
      name_key: f.nameKey,
      label: f.label,
      kind: f.kind,
      required: f.required,
      use_for_title: f.useForTitle,
      ...(f.kind === "Select"
        ? { options: f.options, ...(f.options.length === 0 ? { options_unavailable: true } : {}) }
        : {}),
      ...(f.kind === "Tag" ? { links_to: f.tagType ?? null, ...linkable(f.nameKey) } : {}),
      settable: (FA_ALLOWED_KINDS as readonly string[]).includes(f.kind),
    })),
    note: "Field definitions only; no records were read and nothing was changed. 'settable' means create_flexible_asset / update_flexible_asset can set the field; the type must still be enabled for writes. links_to is what a Tag field links to (null when IT Glue does not report it). linkable means the server's settings let create_flexible_asset's `links` set it and update_asset_links change it; linkable_reason says why not. The record and the ids to link are still checked at the time. Domains are set by name with create_flexible_asset's `domains` and changed with update_asset_domains. A Select field with options_unavailable true had no readable options, so its value is not validated; check it against IT Glue before writing.",
  });
}

