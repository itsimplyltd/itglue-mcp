/**
 * Tool-definition decoration for the write tools: attaches the shared change
 * card `_meta`, the preview-by-default description and the confirm arguments.
 * Kept out of the big tool list so the contract lives in one place.
 */
import { CARD_TOOLS, CHANGE_CARD_META } from "./write-card.js";
import { CONFIG_FIELDS, CONFIG_WRITE_ENV } from "./configuration-update.js";

type ToolDef = {
  name: string;
  description?: string;
  inputSchema?: { properties?: Record<string, unknown>; [k: string]: unknown };
  [k: string]: unknown;
};

const CONFIRM_EXISTING = {
  confirm: { type: "boolean", description: "Set true to actually write; requires expected_updated_at. Default false returns a preview only." },
  expected_updated_at: { type: "string", description: "Required with confirm=true: the updated_at returned by the preview. The write is refused if the record has changed since." },
};
const CONFIRM_CREATE = {
  confirm: { type: "boolean", description: "Set true to actually create; requires preview_token. Default false returns a preview only." },
  preview_token: { type: "string", description: "Required with confirm=true: the preview_token returned by a preview with identical arguments (valid 10 minutes)." },
};

const PREVIEW_EXISTING =
  "PREVIEW BY DEFAULT: returns what would change and the record's updated_at, and writes nothing. To write, call again with the same arguments plus confirm=true AND expected_updated_at set to the preview's updated_at (required; refused if missing or if the record changed). The result is re-read to verify the write. ";
const PREVIEW_CREATE =
  "PREVIEW BY DEFAULT: returns the fields that would be created (with duplicate warnings where cheap) and a preview_token, and writes nothing. To create, call again with the same arguments plus confirm=true AND preview_token (required; refused if missing, expired after 10 minutes, or if any argument changed). The new record is re-read to verify. ";

const KIND: Record<string, "existing" | "create"> = {
  create_document: "create",
  create_document_section: "create",
  create_location: "create",
  create_contact: "create",
  create_configuration: "create",
  create_related_items: "create",
  create_configuration_interface: "create",
  update_configuration_interface: "existing",
  create_attachment: "create",
  publish_document: "existing",
  archive_document: "existing",
  unarchive_document: "existing",
  update_document_section: "existing",
  delete_document_section: "existing",
  update_location: "existing",
  update_contact: "existing",
  archive_configuration: "existing",
  unarchive_configuration: "existing",
  archive_flexible_asset: "existing",
  unarchive_flexible_asset: "existing",
};

export function updateConfigurationTool(): ToolDef {
  const properties: Record<string, unknown> = {
    id: { type: ["string", "number"], description: "Configuration ID (positive integer)" },
  };
  for (const [k, kind] of Object.entries(CONFIG_FIELDS)) {
    properties[k] = kind === "id"
      ? { type: "number", description: `${k} (positive integer id)` }
      : { type: "string", description: kind === "date" ? `${k} (YYYY-MM-DD)` : k };
  }
  Object.assign(properties, CONFIRM_EXISTING);
  return {
    name: "update_configuration",
    description:
      "Update fields of an existing IT Glue configuration. " + PREVIEW_EXISTING +
      `Disabled unless ${CONFIG_WRITE_ENV}=true on the server. Configurations synced from Datto RMM / Autotask PSA are overwritten by the next sync, so the tool checks the raw sync signals (returned as a sync block). IT Glue's API rejects every field except purchased_at on a synced record, so a synced record accepts ONLY purchased_at (hostname, primary_ip, mac_address, notes and all other fields are refused in the preview; change them in Autotask / Datto RMM). If the sync state cannot be determined the tool refuses every field, purchased_at included. Unsynced records accept all settable fields. ` +
      "Passwords, attachments, interfaces and restricted are never touched.",
    inputSchema: { type: "object", properties, required: ["id"] },
  };
}

export function decorateWriteTools<T extends ToolDef>(tools: T[]): T[] {
  const out: ToolDef[] = tools.map((t) => {
    const kind = KIND[t.name];
    let next: ToolDef = { ...t };
    if (kind) {
      const props = { ...(t.inputSchema?.properties ?? {}), ...(kind === "create" ? CONFIRM_CREATE : CONFIRM_EXISTING) };
      next = {
        ...next,
        description: `${t.description ?? ""} ${kind === "create" ? PREVIEW_CREATE : PREVIEW_EXISTING}`.trim(),
        inputSchema: { ...t.inputSchema, properties: props },
      };
    }
    if ((CARD_TOOLS as readonly string[]).includes(t.name)) next._meta = CHANGE_CARD_META;
    return next;
  });
  if (!out.some((t) => t.name === "update_configuration")) {
    const idx = out.findIndex((t) => t.name === "unarchive_configuration");
    const def = { ...updateConfigurationTool(), _meta: CHANGE_CARD_META };
    out.splice(idx >= 0 ? idx + 1 : out.length, 0, def);
  }
  return out as T[];
}
