# IT Glue MCP Server

A Model Context Protocol (MCP) server that provides Claude with access to IT Glue documentation and asset management.

## One-Click Deployment

[![Deploy to DO](https://www.deploytodo.com/do-btn-blue.svg)](https://cloud.digitalocean.com/apps/new?repo=https://github.com/WYRE-AI/itglue-mcp/tree/main)

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/WYRE-AI/itglue-mcp)

> [!NOTE]
> Unlike the other Wyre MCP servers, this one talks to the IT Glue API directly and
> has **no private `@wyre-ai/*` runtime dependency**, so the one-click build
> does not need a GitHub Packages token — the cloud builder's `npm ci` only pulls
> public packages. (A `read:packages` token is only needed to install the published
> `@wyre-ai/itglue-mcp` package itself; see [Installation](#installation).)
> The DigitalOcean target builds the full Docker image and runs the complete MCP
> server over HTTP and is the recommended path; this repo does not ship a Workers
> entrypoint (`src/worker.ts`), so prefer DigitalOcean or the prebuilt container
> image (`ghcr.io/wyre-ai/itglue-mcp`).

## Installation

This package is published to the **GitHub Packages** npm registry, which requires a
token even for public packages. Authenticate npm once, then install:

```bash
# Authenticate npm to GitHub Packages (token needs the read:packages scope)
export NODE_AUTH_TOKEN=$(gh auth token)   # or a PAT with read:packages

npm install @wyre-ai/itglue-mcp
```

Or use the Docker image:

```bash
docker pull ghcr.io/wyre-ai/itglue-mcp:latest
```

## Configuration

The server accepts credentials via environment variables:

| Variable | Description | Required |
|----------|-------------|----------|
| `ITGLUE_API_KEY` | Your IT Glue API key (format: ITG.xxx) | Yes (env mode) |
| `ITGLUE_JWT` | A user-session JWT used as an optional **fallback** for document-folder operations on tenants whose API key cannot access the Document Folders resource yet. See [JWT fallback for document-folder operations](#jwt-fallback-for-document-folder-operations). | No |
| `ITGLUE_REGION` | API region: `us`, `eu`, or `au` (default: `us`) | No |
| `ITGLUE_BASE_URL` | Override the IT Glue API base URL (advanced) | No |
| `ITGLUE_FA_PASSWORD_PASSTHROUGH_TYPE_IDS` | Comma-separated flexible asset type IDs (that are also in `ITGLUE_FA_WRITABLE_TYPE_IDS`) whose Password traits `update_flexible_asset` resends unchanged, as the embedded password id read from the record. Default empty: such records are refused. | No |
| `ITGLUE_FA_WRITABLE_TYPE_IDS` | Comma-separated flexible asset **type IDs** that `update_flexible_asset` and `create_flexible_asset` may write. Unset or empty means the tool refuses every write. | No |
| `ITGLUE_FA_DOMAIN_TYPE_IDS` | Comma-separated flexible asset type IDs (that are also in `ITGLUE_FA_WRITABLE_TYPE_IDS`) whose Domains tag field `update_asset_domains` may change and `create_flexible_asset` may set through `domains`. Unset or empty means neither can | No |
| `ITGLUE_FA_LINK_KINDS` | The kinds of record `update_asset_links` may link and `create_flexible_asset` may set through `links`, on every type in `ITGLUE_FA_WRITABLE_TYPE_IDS`: any of `configurations`, `locations` and `contacts`, comma-separated. A field's kind comes from its live definition, so new and renamed fields need no change here. Unset or empty means no links at all; any other word refuses every link. | No |
| `ITGLUE_FA_LINK_BLOCK` | Types and fields that are never linked, as `<type id>` (the whole type) or `<type id>:<field id>\|<field id>` entries separated by `;`, for example `123;456:7001\|7002`. Field ids are IT Glue's numeric ids (the `id` in `get_flexible_asset_type_fields`), so renaming a field does not unblock it. Empty blocks nothing. An unreadable entry refuses every link; a field id the type does not have refuses links on that type. | No |
| `ITGLUE_FA_LINK_PASSWORD_FIELDS` | The only Passwords fields that may be linked, as `<type id>:<field id>\|<field id>` entries separated by `;`. `ITGLUE_FA_LINK_KINDS` must also be set, and `ITGLUE_FA_LINK_BLOCK` wins over this. Empty (the default) means none. An unreadable entry refuses every link; an id that is not a Passwords field of the type refuses links on that type. | No |
| `ITGLUE_FA_BLOCKED_VALUES` | Values `update_flexible_asset` and `create_flexible_asset` refuse to set, as `<type id>:<field name-key>=<value>` entries separated by `;`. Example: `123:status=Approved`. A value already on a record is resent unchanged. An entry that cannot be read, or that names a field the type does not have, refuses the write. | No |
| `ITGLUE_FA_CREATE_ORG_IDS` | Comma-separated organisation IDs in which `create_flexible_asset` may create records. Unset or empty means create is refused everywhere. `update_flexible_asset` is not affected. | No |
| `ITGLUE_FA_CREATE_CLIENT_TYPES` | Further organisations in which `create_flexible_asset` may create particular types, as `<type id>:<org id>\|<org id>` or `<type id>:all` entries separated by `;`, for example `123:11\|22;456:all`. Adds to `ITGLUE_FA_CREATE_ORG_IDS`; each type must also be in `ITGLUE_FA_WRITABLE_TYPE_IDS`. Unset or empty adds nothing; any unreadable entry means the whole setting grants nothing. | No |
| `ITGLUE_FA_TOKEN_SECRET` | HMAC key (at least 32 characters; shorter values are ignored) for `create_flexible_asset` preview tokens. If unset, a random key is generated per process, so tokens do not survive a restart or span replicas (run the preview again). | No |
| `ITGLUE_FA_ARCHIVE_ORG_IDS` | Organizations whose flexible assets `archive_flexible_asset` and `unarchive_flexible_asset` may change: comma-separated organization ids, or the single word `all`. The asset type must also be in `ITGLUE_FA_WRITABLE_TYPE_IDS`. Unset or empty means both tools refuse everything, as does anything unreadable (including `all` mixed with ids). | No |
| `ITGLUE_CONFIG_WRITE_ENABLED` | Set to `true` to enable `update_configuration`. Unset or any other value: the tool refuses every call. Verify the sync detection live (see [Preview-first writes](#preview-first-writes-and-the-change-card)) before turning this on. | No |
| `MCP_TRANSPORT` | Transport: `stdio` (local) or `http` (remote). Defaults to `stdio` when run via `npx`/`node`, and to `http` in the Docker image. | No |
| `MCP_HTTP_PORT` | Port for HTTP transport (default: `8080`) | No |
| `MCP_HTTP_HOST` | Bind address for HTTP transport (default: `0.0.0.0`) | No |
| `AUTH_MODE` | `env` (read credentials from environment) or `gateway` (read per-request credentials from HTTP headers). Default: `env`. | No |

Alternative: When `AUTH_MODE=gateway`, the MCP Gateway injects credentials per request via HTTP headers instead of environment variables. See [Remote Deployment](#remote-deployment-http-streamable).

### JWT fallback for document-folder operations

**A JWT is optional** — it is only needed if your tenant's API key can't access Document Folders yet. Every folder-related path tries your API key first:

- `search_documents` — defaults to a folder-inclusive listing (`filter[document_folder_id]=null` returns all documents, foldered ones included; each result carries its `documentFolderId`). If the tenant's API rejects that filter, the server retries the `[ne]` filter form and finally degrades to the legacy root-only listing, saying so in the result. No JWT is involved at any layer.
- `list_document_folders` — IT Glue's public (API-key) API now documents a Document Folders resource, which is rolling out across tenants through 2026. The server tries the API key first (on the organization-relationship path, then the top-level `/document_folders` path) and only falls back to a JWT if the key is rejected.
- `create_document` — the name-based folder picker uses the same API-key-first enumeration, then a configured JWT; if neither can list folders, it prompts for a folder URL / sibling-document URL / numeric folder ID as the last resort.

If you do need the JWT fallback, provide it in whichever way matches your deployment:

| Mode | How to supply the JWT |
|------|-----------------------|
| Local / env (`AUTH_MODE=env`) | Set the `ITGLUE_JWT` environment variable. |
| Remote gateway (`AUTH_MODE=gateway`) | Send the `X-ITGlue-JWT` request header. |
| Interactive clients (Claude Desktop/Code) | Leave it unset — the server prompts you to paste a JWT on first use and caches it for the session. |

> **Headless deployments (Docker, cloud):** there is no one to answer the interactive prompt, so if your tenant's API key cannot enumerate folders you must set `ITGLUE_JWT` (env mode) or send `X-ITGlue-JWT` (gateway mode) for folder enumeration to work.

**Retrieving a JWT from your browser:**

1. Sign in to IT Glue in your browser.
2. Open DevTools → **Network** tab.
3. Click any request to `itg-api-*.itglue.com`.
4. Copy the value of the `Authorization: Bearer <token>` request header — the `<token>` part is your JWT.

> **Expiry:** IT Glue JWTs are short-lived (~2 hours). A JWT placed in `ITGLUE_JWT` on a long-running container will go stale and the JWT fallback will start failing until it is refreshed. Interactive clients are simply re-prompted on expiry. API-key operations are unaffected.

## Available Tools

### Organizations

- **search_organizations** - Search for organizations with optional filtering by name, type, status, or PSA ID
- **get_organization** - Get a specific organization by ID

### Configurations (Devices/Assets)

- **search_configurations** - Search for configurations with filtering by organization, name, type, status, serial number, RMM ID, or PSA ID
- **get_configuration** - Get a specific configuration by ID
- **archive_configuration** - Archive a configuration (soft delete — hides it from normal views but keeps it recoverable). Reversible with `unarchive_configuration`. Configurations synced from a PSA/RMM integration (`psaIntegration: enabled` / `syncActive: true`) may be restored or updated by the next sync, so tidy up the source system (Autotask / Datto RMM) first
- **unarchive_configuration** - Restore a previously archived configuration so it appears in normal views again
- **create_configuration** - Create a configuration (requires `organization_id`, `name`, `configuration_type_id`; other settable fields as for `update_configuration`). Preview-first; off unless `ITGLUE_CONFIG_WRITE_ENABLED=true`; warns about a same-name or same-serial configuration in the organisation
- **create_configuration_interface** - Add a network interface (name, IPv4/IPv6, MAC, primary, notes) to an existing configuration. Preview-first; off unless `ITGLUE_CONFIG_WRITE_ENABLED=true`; refuses restricted and archived configurations; warns about duplicate IP/MAC and a second primary
- **update_configuration_interface** - Change `name`, `ip_address`, `mac_address`, `primary` or `notes` of one interface (`configuration_id` and `interface_id` required). Preview-first with `expected_updated_at`; off unless `ITGLUE_CONFIG_WRITE_ENABLED=true`; refuses an interface that is not on that configuration, restricted and archived configurations, RMM-synced configurations and unknown sync state
- **delete_configuration_interface** - Permanently delete one interface (IT Glue has no undo). Preview shows every value that will be lost and returns a single-use `preview_token`; same refusals as the update tool
- **create_related_items** - Link a record to 1 to 25 others (configurations, documents, flexible_assets, passwords, contacts, locations, domains). Preview-first; same organisation only; restricted or unreadable records are refused; passwords show id, name and username only

### Locations (Addresses/Sites)

- **search_locations** - Search an organization's locations (built-in address/site records), filtering by organization, name, city, region, or country. Results include the address fields and phone number.
- **get_location** - Get a specific location by ID, including its full address and phone number
- **create_location** - Create a new location for an organization (requires `name`, typically `country_id`)
- **update_location** - Update an existing location; only the fields you supply are changed

### Passwords

- **search_passwords** - Search for password entries (metadata only, no actual passwords in results)
- **get_password** - Get a specific password entry including the actual password value

### Documents

- **search_documents** - Search for documents with filtering by organization, name, or folder. Defaults to a folder-inclusive listing (each result carries its `documentFolderId`), degrading gracefully to a root-only listing on tenants whose API rejects the folder filter
- **get_document** - Get a specific document by ID, including its sectioned body. Renders as an interactive card in MCP Apps hosts — see [Interactive Document Card](#interactive-document-card-mcp-apps)
- **list_document_folders** - List an organization's document folders (names and IDs). Works with an API key on tenants where IT Glue exposes the Document Folders resource; falls back to a JWT otherwise — see [JWT fallback for document-folder operations](#jwt-fallback-for-document-folder-operations)

### Attachments

- **create_attachment** - Attach a file to a checklist, checklist template, configuration, contact, document, domain, flexible asset, location, password, SSL certificate or ticket. Base64 in. Also the only supported route to a picture in a document body — see [Images in documents](#images-in-documents)
- **list_attachments** - List a record's attachments, with their download URLs

### Flexible Assets

- **search_flexible_assets** - Search for flexible assets (requires flexible_asset_type_id)
- **get_flexible_asset_type_fields** - Describe a type's fields (numeric id, name-key, label, kind, required, Select options, whether the write tools can set it, and for a Tag field what it links to and whether it is `linkable` on this server, with the reason when not) so you can build traits and links for create/update. Field definitions only, read-only. IT Glue keeps a Select field's choices in the field's `default-value` attribute (one per line); that is what is read, with `options` as a fallback. A Select with no readable options is returned with `options_unavailable: true` and is not validated on create/update (fail-open)
- **update_flexible_asset** - Set trait values on an existing flexible asset (preview by default). See [Updating flexible assets](#updating-flexible-assets)
- **archive_flexible_asset** - Archive a flexible asset (soft delete: hides it from normal lists but keeps it). Reversible with `unarchive_flexible_asset`. Preview by default. See [Archiving flexible assets](#archiving-flexible-assets)
- **unarchive_flexible_asset** - Restore an archived flexible asset. Preview by default
- **list_contacts** - List one organization's contacts (id, name, title, type, location), optionally only names containing some text. Email addresses, phone numbers and notes are not returned
- **create_contact** - Create a contact in one organization (preview by default). `first_name` required; also `last_name`, `title`, `contact_type` (by name), `location_id` (same organization only), `important`, `notes`, `emails` and `phones`. The preview warns about a contact with the same name or email address, and when the organization's contacts look synced from another system
- **update_contact** - Update a contact (preview by default). Only the fields supplied change, but `emails` and `phones` each replace the whole list. The preview warns when an email address, phone number or contact type changes, because those may be used to check who is asking. A restricted contact is refused, `restricted` cannot be set, and IT Glue itself refuses changes to a contact synced from another system. There is no archive or delete: IT Glue has no archive for contacts, and this server offers no delete
- **list_domains** - List every domain IT Glue holds for one organization, with registrar and expiry. IT Glue's API has no way to add, change or remove a domain
- **update_asset_domains** - Add or remove domains, by name, on the Domains tag field of a flexible asset (preview by default). Only for types listed in both `ITGLUE_FA_WRITABLE_TYPE_IDS` and `ITGLUE_FA_DOMAIN_TYPE_IDS`; a domain to add must already belong to the same organization, and the field is never left empty
- **update_asset_links** - Add or remove links to existing configurations, locations, contacts or passwords, by id, on one Tag field of a flexible asset (preview by default). The field's live definition decides the kind, limited by `ITGLUE_FA_LINK_KINDS`, `ITGLUE_FA_LINK_BLOCK` and `ITGLUE_FA_LINK_PASSWORD_FIELDS`. The preview shows the field's label and kind, and each configuration's type; whether that type suits the field is for the reader to judge. A record to add must belong to the same organization and be neither restricted nor archived (a contact for which IT Glue reports no restricted flag is refused), and password values are never read. A personal password is refused, and one attached to another record is flagged
- **create_flexible_asset** - Create a flexible asset (preview by default, confirmed with a `preview_token`). See [Creating flexible assets](#creating-flexible-assets)

### Updating flexible assets

`update_flexible_asset` takes `{ id, traits, confirm?, expected_updated_at? }`, where `traits` maps kebab-case trait name-keys (as defined on the asset type) to new values.

**Why it resends every trait.** IT Glue's `PATCH /flexible_assets/:id` *replaces* the whole `traits` object: its documentation says "Any traits you don't specify will be deleted". Sending only the field you want to change would silently wipe every other field. The tool therefore reads the record, builds the full trait set, applies your changes, and sends all of it. Trait keys are read from the raw API response, not from `search_flexible_assets` output, which camelCases keys and drops relationships.

How it behaves:

1. **Preview by default.** With `confirm` omitted or false it writes nothing and returns before/after per changed trait, the untouched traits that would be resent, the record's `updated_at`, and the counts of related items and embedded passwords.
2. **Type allow-list.** Only types listed in `ITGLUE_FA_WRITABLE_TYPE_IDS` can be written. Unset means nothing is writable.
3. **Writable kinds:** `Text`, `Textbox`, `Number`, `Date` (`YYYY-MM-DD`), `Select` and `Checkbox` (boolean). Requests for `Tag`, `Password`, `Upload` or any other kind, or for a key that is not a field of the type, are refused.
4. **Round-trip safety.** Tag values are converted from their read shape to ids; if that is not unambiguous the call is refused. A Checkbox that is absent on read is sent as an explicit `false`. A record holding an `Upload` value is refused. A record holding a `Password` value (read as the embedded password's id, never its secret) is refused unless its type is in `ITGLUE_FA_PASSWORD_PASSTHROUGH_TYPE_IDS`, in which case the id is resent unchanged and checked after the write; a Password key in `traits` is always refused. If IT Glue rejects the PATCH (for example the API key cannot touch passwords) the error is returned with what a fresh read of the record shows, because IT Glue can apply part of a request it refuses. A record with traits its type does not define is refused. Password values are never returned.
5. **Concurrency and flow.** The flow is: preview, then confirm with the preview's `updated_at`. `confirm=true` REQUIRES `expected_updated_at` and is refused without it. The record's `updated-at` is re-read immediately before the write, and the call is refused if it differs from `expected_updated_at` or from the first read.
6. **Verification.** After the PATCH the record is re-read. Changed keys must equal the requested values, all other traits must be unchanged, and the related-item and password counts must be unchanged. Any difference is returned as an error beginning `WRITE APPLIED BUT VERIFICATION FAILED`, so a partial or lossy write cannot read as success.

### Archiving flexible assets

`archive_flexible_asset` and `unarchive_flexible_asset` take `{ id, confirm?, expected_updated_at? }`.

IT Glue has no archive endpoint for flexible assets: `archived` is an attribute on `PATCH /flexible_assets/:id`, and that request deletes any trait it is not sent. So both tools work as `update_flexible_asset` does: they resend every trait, plus `archived`, and re-read the record to check that `archived` has the requested value and every trait is unchanged. Neither ever sends `DELETE`.

- **Allow-lists.** The type must be in `ITGLUE_FA_WRITABLE_TYPE_IDS`, and the record's own organization, read live, in `ITGLUE_FA_ARCHIVE_ORG_IDS`.
- **Refusals.** Everything `update_flexible_asset` refuses (restricted records, `Upload` values, `Password` values on types without passthrough, unreadable values, empty required fields), plus a record holding a value listed in `ITGLUE_FA_BLOCKED_VALUES` (archiving would hide it), and a record for which IT Glue does not report `archived` as true or false.
- **Already there.** A record already in the requested state is reported as such and nothing is written.
- **Flow.** Preview by default; `confirm: true` requires the preview's `updated_at` as `expected_updated_at`.
- **After the write.** If the record cannot be re-read, the result says the outcome is unclear: check the record in IT Glue and do not retry.

Other records may still link to an archived record. Unarchiving may leave two records with the same title if a newer one was created in the meantime; this is not checked.

### Creating flexible assets

`create_flexible_asset` takes `{ organization_id, flexible_asset_type_id, traits, links?, domains?, confirm?, preview_token?, allow_duplicate? }`.

1. **Type and organisation allow-lists.** The type must be in `ITGLUE_FA_WRITABLE_TYPE_IDS` (the same list as `update_flexible_asset`). The organisation must be in `ITGLUE_FA_CREATE_ORG_IDS` (any writable type), or the type's entry in `ITGLUE_FA_CREATE_CLIENT_TYPES` must name it or be `all`. The organisation is then read; if it cannot be, nothing is created. Its name and id are shown in the preview.
2. **Validation.** Every `traits` key must be a field of the type, of kind `Text`, `Textbox`, `Number`, `Date`, `Select` or `Checkbox`, with a value of the right type. `Tag`, `Password` and `Upload` keys are always refused in `traits`. Every required field must be supplied; a type with a required Password or Upload field cannot be created by this tool.
3. **Links.** `links` maps a Tag field's name-key to the ids of existing records. The same fields as `update_asset_links`: those `get_flexible_asset_type_fields` marks `linkable`. Every target passes the same checks as `update_asset_links`, on preview and again on confirm. A required Tag field must be supplied here, except a Domains field: `domains` takes domain names, needs the type in `ITGLUE_FA_DOMAIN_TYPE_IDS`, and passes the same checks as `update_asset_domains`.
4. **Passwords** are never accepted. Each Password field on the type is left empty and the preview and result say to fill it in by hand in IT Glue.
5. **Body.** The supplied traits, the linked ids, and every Checkbox you did not supply as an explicit `false` (as in `update_flexible_asset`).
6. **Duplicate guard.** The organisation's existing records of that type are compared on every "use for title" field supplied as text (trimmed, case-insensitive, all must match). A match is flagged in the preview and refuses the confirm unless `allow_duplicate=true`. A record that matches except for a title field left blank on it is only warned about, with its id. If some title fields cannot be compared, the preview warns. A type with no title field skips the check, and the preview says so.
7. **Preview by default.** Writes nothing. Returns the organisation, the type, the exact traits that would be sent, each link by name and id, any warnings and a `preview_token`: `<issued_at_unix>.<hex>`, an HMAC-SHA256 (server secret) over the canonical arguments (links included) and the issue time. It is valid for 10 minutes and is not bound to a caller (the server receives no caller identity).
8. **Confirm.** `confirm=true` REQUIRES the `preview_token`. The token is verified before any network call; if it is missing, malformed, expired, dated in the future (beyond 30 seconds of skew) or does not match the current arguments, nothing is written. All checks, including the duplicate guard, are re-run, then `POST /flexible_assets` is sent once. If it fails or its result is unclear, search for the record before retrying.
9. **Verification.** The new record is re-read and every supplied trait compared (numbers numerically, an unticked checkbox as absent, links as a set). Any difference is returned as an error beginning `CREATED BUT VERIFICATION FAILED`, with the new id.

### Preview-first writes and the change card

**Breaking change:** every write tool is now PREVIEW BY DEFAULT, as `update_flexible_asset` and `create_flexible_asset` already were. A call without `confirm: true` writes nothing and returns what would change. Callers that relied on an immediate write must now confirm.

- Tools: `create_document`, `publish_document`, `archive_document`, `unarchive_document`, `create_document_section`, `update_document_section`, `delete_document_section`, `create_location`, `update_location`, `create_contact`, `update_contact`, `create_attachment`, `archive_configuration`, `unarchive_configuration`, `archive_flexible_asset`, `unarchive_flexible_asset`, plus `update_configuration`, `create_configuration`, `create_configuration_interface`, `update_configuration_interface`, `delete_configuration_interface` and `create_related_items`.
- **Existing records** (update, archive, unarchive, publish, delete): the preview returns `updated_at`; `confirm: true` REQUIRES `expected_updated_at` and is refused if it is missing or stale. (Document sections that report no `updated-at` use a content hash as the version stamp.)
- **Creates** (`create_document`, `create_document_section`, `create_location`, `create_contact`, `create_attachment`, `create_configuration`, `create_configuration_interface`, `create_related_items`): the preview returns a `preview_token` (HMAC over the arguments, valid 10 minutes, key `ITGLUE_FA_TOKEN_SECRET`); `confirm: true` REQUIRES it. Previews warn about a same-name location or document in the organisation.
- After a write the record is re-read and verified where the API allows.
- **Change card.** All of these tools (and the two flexible asset tools) advertise the MCP Apps card `ui://itglue/change-card.html`. Results carry a normalised `_card` (`action`, `entityType`, `recordName`, `recordUrl`, `changes[]`, `warnings[]`, `confirmArgs`); the card shows a before/after table and a Confirm button that calls the same tool back with `confirmArgs`, then shows the verification result. All IT Glue text is rendered as text, never markup. Hosts without MCP Apps support just see the extra `_card` key in the JSON. Rebuild the card with `npm run build:ui`.

#### create_configuration

Gated by the same `ITGLUE_CONFIG_WRITE_ENABLED` switch as `update_configuration`; there is no organisation allow-list. Unknown keys, `restricted` and sync or PSA/RMM linkage fields are refused. A configuration that a Datto RMM or Autotask sync later manages is then governed by that sync.

#### create_configuration_interface

Adds a network interface to an existing configuration (`configuration_id`; `name`, `ip_address` IPv4 or IPv6, `mac_address` stored colon-separated uppercase, `primary`, `notes`; at least one of name, ip_address, mac_address). `POST /configurations/{id}/relationships/configuration_interfaces`. Gated by `ITGLUE_CONFIG_WRITE_ENABLED`. Restricted and archived configurations are refused; the preview warns about an interface with the same IP or MAC and about another primary interface. Works on synced configurations (interfaces are not covered by the sync field ownership). IT Glue documents no port attribute, so there is none.

#### update_configuration_interface and delete_configuration_interface

`PATCH` / `DELETE /configurations/{configuration_id}/relationships/configuration_interfaces/{interface_id}` (both documented under "Configuration Interfaces" at https://api.itglue.com/developer/). Gated by `ITGLUE_CONFIG_WRITE_ENABLED`; no extra setting. Both refuse, before any write: an interface that does not belong to `configuration_id` (an interface id is never acted on alone), restricted and archived configurations, **RMM-synced configurations** (Datto RMM owns and repopulates their interfaces) and configurations whose sync state cannot be determined. Unsynced and Autotask-only configurations are allowed.

- `update_configuration_interface` (`configuration_id`, `interface_id`; at least one of `name`, `ip_address`, `mac_address`, `primary`, `notes`; then `confirm`, `expected_updated_at`): validated like create. The preview shows before and after for changed fields only, the interface's `updated_at`, and warns about a duplicate IP or MAC and about another primary interface. Confirm refuses if the interface changed since, then re-reads and verifies (MACs compared normalised).
- `delete_configuration_interface` (`configuration_id`, `interface_id`, `confirm`, `preview_token`): the preview lists the current name, IP, MAC, primary and notes as what will be lost and warns when it is the primary interface. The `preview_token` is an HMAC bound to the configuration id, interface id and the interface's `updated_at`, valid 10 minutes, single use. Confirm re-lists the configuration's interfaces and verifies the interface is gone.
- A 4xx at confirm is reported with at most three title or detail strings of 200 characters, never the rest of the body, and says nothing changed.

#### create_related_items

Not behind the configuration switch. `POST /{resource_type}/{resource_id}/relationships/related_items` with `destination_id`, `destination_type` and optional `notes`. Before any write the source and every destination are read; the call is refused if any is restricted, unreadable, or in a different organisation from the source. Existing links are flagged in the preview, and after the write the source's related items are re-read to confirm each new link. A password value is never requested.

#### update_configuration

Off unless `ITGLUE_CONFIG_WRITE_ENABLED=true`. Settable: `name`, `hostname`, `primary_ip`, `mac_address`, `default_gateway`, `serial_number`, `asset_tag`, `position`, `installed_by`, `purchased_by`, `notes`, `operating_system_notes`, `warranty_expires_at`, `installed_at`, `purchased_at`, `configuration_status_id`, `contact_id`, `location_id`, `manufacturer_id`, `model_id`, `operating_system_id`, `configuration_type_id`. Passwords, attachments, interfaces and `restricted` are never touched.

**Sync safety.** A configuration synced from Datto RMM or Autotask is overwritten by the next sync. The library-normalised `psaIntegration` / `syncActive` are not reliable, so `get_configuration` and the `update_configuration` preview carry a `sync` block (`synced: true | false | "unknown"`, `sources`, `signals`) derived from the raw JSON:API document (`include=adapters_resources,rmm_records,rmm_adapters_resources`). On a record positively detected as synced (Autotask PSA, Datto RMM or both), IT Glue's API rejects every attribute except `purchased_at` (HTTP 422, observed 2026-12-22), so synced records accept ONLY `purchased_at`; a request naming any other field (`notes` included) is refused whole in the preview with nothing written, and the message says to change it in the source system (Autotask / Datto RMM). If the sync state cannot be determined the tool fails closed and refuses every field, `purchased_at` included. Unsynced records accept all settable fields. A 422 at confirm time is reported with IT Glue's error title/detail only.

### User Metrics

- **search_user_metrics** - Search user activity metrics: per-user, per-organization, per-resource-type counts of `created` / `viewed` / `edited` / `deleted` actions, bucketed by date. Filter by `user_id`, `organization_id`, `resource_type`, and a `start_date` / `end_date` range; sort by `id`, `created`, `viewed`, `edited`, `deleted`, or `date` (prefix `-` for descending).

  This is the raw data behind IT Glue's user reputation scores, so it answers "who is actually maintaining documentation" — per tech, per client, per resource type.

  **Date-range rules** (verified live against `api.itglue.com`, 2026-08-06):

  - The range may span at most **7 days end-to-start** — so `2026-08-01,2026-08-08` is accepted (8 calendar days) and `2026-08-01,2026-08-09` returns 422. The API compares the *difference*, not the inclusive day count; reading "longer than a week" as 7 inclusive days is off by one in the direction that rejects valid queries.
  - **`end_date` requires `start_date`.** IT Glue rejects a filter beginning with a wildcard (`*,2026-08-07` → 422), so an end alone is a guaranteed error rather than a narrower query. An open *end* (`2026-08-01,*`) is fine.
  - Both violations return the **same** 422 title — *"date range filter cannot be longer than a week, and cannot start with a wildcard"* — so the API cannot tell you which one you hit. The tool checks both itself and says which, without spending the call.
  - Omit both dates to let IT Glue apply its own default window.

  **Gotcha — unknown filter keys are silently ignored.** `filter[not-a-real-key]=x` returns HTTP 200 with the *full unfiltered* result set, not an error (verified live). A typo'd or misremembered filter name therefore looks like a successful, correctly-scoped query while actually returning everything. Cross-check row counts against a deliberately impossible value (`filter[resource-type]=ZZZNoSuchType` correctly returns 0 rows) if a result looks too broad.

### Utility

- **itglue_health_check** - Verify connectivity to IT Glue API

### Interactive Document Card (MCP Apps)

`get_document` renders as an interactive card in MCP Apps hosts (Claude
Desktop/web) showing the document's name, organization, folder, key dates, and a
plain-text preview of its sections; plain-JSON behavior is unchanged in other
hosts. The card is read-only — neutral by default, brandable via
`window.__BRAND__` injection or `MCP_BRAND_*` env vars (`MCP_BRAND_NAME`,
`MCP_BRAND_LOGO_URL`, `MCP_BRAND_PRIMARY_COLOR`, `MCP_BRAND_ACCENT_COLOR`,
`MCP_BRAND_BG`, `MCP_BRAND_TEXT`) — no rebuild needed.

### Images in documents

Getting a picture into a document body is attachment-shaped, not image-shaped.
Verified live against `api.itglue.com`, 2026-08-31:

| What you try | What happens |
|---|---|
| Inline `<svg>` in section HTML | **Silently stripped.** The section saves, returns 200, and the diagram is simply gone from the stored content |
| `<img src="data:image/png;base64,…">` | **Rejected with a 500**, not a validation error |
| `POST /documents/{id}/relationships/document_images` | **404** |
| Upload an attachment, then `<img src="https://…/attachments/{id}">` | Works, and renders inline |

A caveat on that 404, because it is easy to over-read. Document images are a
real resource — the IT Glue web editor creates them, storing a *relative* path
like `/{org_id}/docs/{doc_id}/images/{image_id}` in the section HTML which the
renderer swaps for a signed S3 URL on read. What could not be found is a route
on the **documented public API** to create one; the editor appears to use an
internal endpoint. So the right reading is "no public-API image upload route
found", not "document images do not exist".

Hence `create_attachment`: upload the file, then reference the `downloadUrl` it
returns. The inline-SVG case is the one worth knowing about, because it looks
like a successful write.

```
create_attachment(resource_type="documents", resource_id, file_name, content)
→ reference the returned downloadUrl from an <img src> in update_document_section
→ publish_document
```

Note the sanitiser also drops some inline style properties (`max-width` among
them), so size the image to the width you want rather than relying on CSS.

Pass **raw base64**. If a `data:...;base64,` prefix is left on the front the
tool strips it rather than passing it through: IT Glue stores whatever it is
given, so a prefixed payload uploads "successfully" and produces a corrupt file
that only surfaces when somebody opens it.

## Usage with Claude Code

Add to your `.mcp.json`:

```json
{
  "mcpServers": {
    "itglue": {
      "command": "npx",
      "args": ["@wyre-ai/itglue-mcp"],
      "env": {
        "ITGLUE_API_KEY": "${ITGLUE_API_KEY}",
        "ITGLUE_REGION": "us"
      }
    }
  }
}
```

Or with Docker (local stdio):

```json
{
  "mcpServers": {
    "itglue": {
      "command": "docker",
      "args": [
        "run", "--rm", "-i",
        "-e", "MCP_TRANSPORT=stdio",
        "-e", "ITGLUE_API_KEY",
        "ghcr.io/wyre-ai/itglue-mcp:latest"
      ],
      "env": {
        "ITGLUE_API_KEY": "${ITGLUE_API_KEY}"
      }
    }
  }
}
```

> **Note:** The Docker image defaults to HTTP transport. The `-e MCP_TRANSPORT=stdio` above is required to run it as a local stdio server for Claude Desktop/Code. For server deployments, see [Remote Deployment](#remote-deployment-http-streamable) below.

## Remote Deployment (HTTP Streamable)

For server/cloud deployments, run the server with the HTTP Streamable transport. The Docker image already defaults to `MCP_TRANSPORT=http` on port `8080`, exposing two endpoints:

- `POST /mcp` — MCP Streamable HTTP endpoint (stateless: a fresh server is created per request)
- `GET /health` — unauthenticated health check

### Env mode (single tenant)

Credentials come from environment variables. Use this when one API key serves the deployment:

```bash
docker run -d \
  --name itglue-mcp \
  -p 8080:8080 \
  -e ITGLUE_API_KEY="ITG.xxxxxxxx" \
  -e ITGLUE_REGION="us" \
  --restart unless-stopped \
  ghcr.io/wyre-ai/itglue-mcp:latest

# Verify
curl http://localhost:8080/health
# {"status":"ok","transport":"http","authMode":"env",...}
```

Clients connect to `http://<host>:8080/mcp` using the MCP Streamable HTTP transport.

### Gateway mode (multi-tenant / hosted)

When deployed behind an MCP Gateway (e.g. `mcp.wyre.ai`), set `AUTH_MODE=gateway`. Credentials are then injected per request via HTTP headers rather than environment variables:

```bash
docker run -d \
  --name itglue-mcp \
  -p 8080:8080 \
  -e AUTH_MODE=gateway \
  --restart unless-stopped \
  ghcr.io/wyre-ai/itglue-mcp:latest
```

The gateway supplies credentials on each request via these headers:

| Header | Description | Required |
|--------|-------------|----------|
| `X-ITGlue-API-Key` (or `X-API-Key`) | IT Glue API key | One of API-Key or JWT |
| `X-ITGlue-JWT` | JWT for elevated-scope operations | One of API-Key or JWT |
| `X-ITGlue-Region` | API region: `us`, `eu`, or `au` (default: `us`) | No |
| `X-ITGlue-Base-URL` | Override the IT Glue API base URL | No |

Requests missing both `X-ITGlue-API-Key` and `X-ITGlue-JWT` receive a `401`. The `/health` endpoint reports `"authMode":"gateway"` in this mode.

### Running without Docker

The same transport works from an installed/built copy by setting `MCP_TRANSPORT=http`:

```bash
MCP_TRANSPORT=http MCP_HTTP_PORT=8080 ITGLUE_API_KEY="ITG.xxxxxxxx" \
  npx @wyre-ai/itglue-mcp
```

## Example Queries

Once configured, you can ask Claude:

- "Search for organizations containing 'Acme' in IT Glue"
- "Get the configuration details for device ID 12345"
- "Find all passwords for organization ID 100"
- "Search for flexible assets of type 54321"

## Security Notes

- Password search results do not include actual password values for security
- Use `get_password` with explicit ID to retrieve password values
- Store your API key securely using environment variables or a secrets manager
- The API key should have appropriate read permissions in IT Glue

## License

Apache-2.0

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.
