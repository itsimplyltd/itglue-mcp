/**
 * archive_flexible_asset and unarchive_flexible_asset.
 *
 * IT Glue has no archive endpoint for flexible assets: `archived` is a writable attribute on
 * PATCH /flexible_assets/:id, and that PATCH deletes every trait it is not sent. So both tools run
 * through updateFlexibleAsset, which resends every trait, applies all of its refusals and verifies
 * the result. Nothing here sends a request that writes.
 *
 * ITGLUE_FA_ARCHIVE_ORG_IDS says whose records may be archived: comma-separated organisation ids,
 * or the single word "all". Unset, empty or unreadable refuses everything.
 */
import { fail, updateFlexibleAsset, type ArchiveRecord, type RawClient, type ToolResult } from "./flexible-asset-update.js";

export const ARCHIVE_ORGS_ENV = "ITGLUE_FA_ARCHIVE_ORG_IDS";

type ArchiveOrgs = "all" | Set<string> | { problem: string };

export function readArchiveOrgs(setting: string | undefined): ArchiveOrgs {
  const value = (setting ?? "").trim();
  if (value === "") return { problem: `archiving and unarchiving flexible assets is not enabled on this server (${ARCHIVE_ORGS_ENV} is not set)` };
  if (value === "all") return "all";
  const ids = value.split(",").map((s) => s.trim()).filter(Boolean);
  if (ids.length === 0 || !ids.every((id) => /^[1-9]\d*$/.test(id))) {
    return { problem: `${ARCHIVE_ORGS_ENV} on this server is malformed (expected comma-separated organisation ids, or the single word all), so no flexible asset can be archived or unarchived until it is fixed` };
  }
  return new Set(ids);
}

/** The type's name, for display only; null when it cannot be read. */
async function typeName(client: RawClient, typeId: string): Promise<string | null> {
  try {
    const doc = await client.getRaw(`/flexible_asset_types/${typeId}`);
    const name = (Array.isArray(doc.data) ? doc.data[0] : doc.data)?.attributes?.["name"];
    return typeof name === "string" && name !== "" ? name : null;
  } catch {
    return null;
  }
}

export async function archiveFlexibleAsset(
  client: RawClient,
  args: Record<string, unknown> | undefined,
  archive: boolean,
  settings: {
    archiveOrgIds: string | undefined;
    writableTypeIds: string | undefined;
    passwordPassthroughTypeIds: string | undefined;
  }
): Promise<ToolResult> {
  const orgs = readArchiveOrgs(settings.archiveOrgIds);
  if (typeof orgs === "object" && "problem" in orgs) return fail(`${orgs.problem}. Nothing was written.`);

  const describe = async (record: ArchiveRecord) => {
    const type = await typeName(client, record.typeId);
    const title = record.name ?? String(args?.["id"]);
    const where = [type ?? `type ${record.typeId}`, record.organizationName ?? `organisation ${record.organizationId}`].join(", ");
    return {
      fields: {
        flexibleAssetType: { id: record.typeId, name: type },
        organization: { id: record.organizationId, name: record.organizationName },
        title: record.name,
      },
      summary: `${archive ? "Archive" : "Unarchive"} flexible asset "${title}" (${where}) (currently ${record.archived ? "archived" : "not archived"}).`,
      warnings: archive
        ? [
            "Archiving hides this record from IT Glue's normal lists but keeps it; unarchive_flexible_asset undoes it.",
            "Other records may still link to it.",
          ]
        : ["Unarchiving returns this record to IT Glue's normal lists. It may duplicate a newer record with the same title; this was not checked."],
    };
  };

  return updateFlexibleAsset(client, args, settings.writableTypeIds, settings.passwordPassthroughTypeIds, undefined, {
    target: archive,
    organizationProblem: (organizationId) => {
      if (organizationId === null) return "could not determine which organisation this record belongs to";
      return orgs === "all" || orgs.has(organizationId)
        ? null
        : `organisation ${organizationId} is not enabled for archiving flexible assets (${ARCHIVE_ORGS_ENV})`;
    },
    describe,
  });
}
