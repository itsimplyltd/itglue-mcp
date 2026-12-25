/**
 * Values the flexible asset write tools refuse to SET, by type and field:
 * ITGLUE_FA_BLOCKED_VALUES = "<type id>:<field name-key>=<value>;<type id>:<field name-key>=<value>"
 *
 * For a value that only makes sense together with a field these tools cannot fill, such as an
 * approval status whose approver is a Tag field. A value already on a record is still resent.
 * A setting that cannot be read, or that names a field the type does not have, refuses the write
 * rather than quietly not applying.
 */
export const BLOCKED_VALUES_ENV = "ITGLUE_FA_BLOCKED_VALUES";

const canon = (v: unknown) => String(v ?? "").trim().replace(/\s+/g, " ").toLowerCase();

export function blockedValueProblem(
  setting: string | undefined,
  typeId: string,
  fieldKeys: Iterable<string>,
  requested: Record<string, unknown>
): string | null {
  const known = new Set(fieldKeys);
  for (const entry of (setting ?? "").split(";").map((s) => s.trim()).filter(Boolean)) {
    const m = /^([1-9]\d*):([a-z0-9-]+)=(.*\S.*)$/.exec(entry);
    if (!m) return `${BLOCKED_VALUES_ENV} on this server has an entry that cannot be read, so no flexible asset can be written until it is fixed`;
    const [, type, key, value] = m;
    if (type !== typeId) continue;
    if (!known.has(key)) return `${BLOCKED_VALUES_ENV} on this server names "${key}", which is not a field of this asset type, so this type cannot be written until it is fixed`;
    if (key in requested && canon(requested[key]) === canon(value)) {
      return `"${key}" cannot be set to "${value.trim()}" through this connector; set it in IT Glue, where the fields that go with it can be filled in`;
    }
  }
  return null;
}
