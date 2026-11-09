import { createInterface } from "node:readline/promises";
import pc from "picocolors";
import type { KinstaClient } from "../api.ts";
import { awaitOperation } from "../operation.ts";
import type { AcceptedResponse, DnsZone, ZoneRecord } from "../types.ts";
import { table } from "../util.ts";

/** Kinsta rejects a TTL under five minutes. */
export const MIN_TTL = 300;
export const DEFAULT_TTL = 3600;

/** The command was refused before anything was written. Exits 2. */
export class DnsUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DnsUsageError";
  }
}

function normalize(name: string): string {
  return name.trim().toLowerCase().replace(/\.$/, "");
}

/**
 * Turn what the operator typed into the fully qualified name the API uses:
 * `@` is the apex, a name already inside the zone is kept, a trailing dot
 * marks a name as absolute, and anything else is relative to the zone.
 */
export function qualifyName(name: string, zone: string): string {
  const raw = name.trim().toLowerCase();
  const apex = normalize(zone);
  if (raw === "@" || raw === "") return apex;
  if (raw.endsWith(".")) return raw.slice(0, -1);
  if (raw === apex || raw.endsWith(`.${apex}`)) return raw;
  return `${raw}.${apex}`;
}

/** A name the zone cannot hold would be refused by the API anyway; say why up front. */
function assertInZone(fqdn: string, zone: DnsZone): void {
  const apex = normalize(zone.name);
  if (fqdn !== apex && !fqdn.endsWith(`.${apex}`)) {
    throw new DnsUsageError(`${fqdn} is outside the zone ${apex}.`);
  }
}

export function parseTtl(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ttl = Number(value);
  if (!Number.isInteger(ttl) || ttl < MIN_TTL) {
    throw new DnsUsageError(`--ttl must be a whole number of seconds, at least ${MIN_TTL}.`);
  }
  return ttl;
}

async function resolveZone(client: KinstaClient, query: string): Promise<DnsZone> {
  const zones = await client.listDnsZones();
  const wanted = normalize(query);
  const found = zones.find((z) => z.id === query.trim() || normalize(z.name) === wanted);
  if (found) return found;

  // A host typed in place of its zone is the likely slip; name the zone.
  const parent = zones.find((z) => wanted.endsWith(`.${normalize(z.name)}`));
  const hint = parent ? ` Did you mean the zone ${parent.name}?` : "";
  throw new DnsUsageError(
    `${wanted} is not a Kinsta DNS zone of this company.${hint} ` +
      `Known: ${zones.map((z) => z.name).join(", ") || "none"}.`,
  );
}

function findRecord(records: ZoneRecord[], type: string, fqdn: string): ZoneRecord | undefined {
  return records.find((r) => r.type.toUpperCase() === type && normalize(r.name) === fqdn);
}

/**
 * Kinsta DNS stores TXT data in zone-file form: each value is one or more
 * quoted strings of at most 255 characters (it reads back as
 * `"v=spf1 -all"`). An unquoted value is quoted and split here, so the
 * operator types what the service asked for and `set` compares like with like.
 */
export function encodeValue(type: string, value: string): string {
  if (type !== "TXT" && type !== "SPF") return value;
  const trimmed = value.trim();
  if (trimmed.startsWith('"')) return trimmed;
  const chunks = trimmed.match(/[\s\S]{1,255}/g) ?? [""];
  return chunks.map((c) => `"${c.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(" ");
}

function valuesOf(record: ZoneRecord): string[] {
  return record.resource_records.map((v) => v.value);
}

function printRecords(records: ZoneRecord[]): void {
  console.log(
    table(
      records.flatMap((r) => {
        const values = valuesOf(r);
        // One row per value; the record's columns only on its first row.
        return (values.length > 0 ? values : [""]).map((value, i) =>
          i === 0 ? [r.type, r.name, String(r.ttl), value] : ["", "", "", value],
        );
      }),
      ["TYPE", "NAME", "TTL", "VALUE"],
    ),
  );
}

async function settle(
  client: KinstaClient,
  accepted: AcceptedResponse,
  label: string,
  noWait: boolean | undefined,
): Promise<void> {
  if (!accepted.operation_id) {
    // The spec leaves operation_id optional; without one there is nothing to poll.
    console.log(
      pc.green("✓") +
        ` ${label} accepted ` +
        pc.dim(`${accepted.message} (no operation id; check MyKinsta)`),
    );
    return;
  }
  if (noWait) {
    console.log(pc.green("✓") + ` ${label} queued ` + pc.dim(accepted.operation_id));
    return;
  }
  await awaitOperation(client, accepted.operation_id, label);
}

export async function dnsZonesCommand(
  client: KinstaClient,
  opts: { json?: boolean } = {},
): Promise<void> {
  const zones = await client.listDnsZones();
  if (opts.json) {
    console.log(JSON.stringify(zones, null, 2));
    return;
  }
  if (zones.length === 0) {
    console.log(pc.dim("No zones on Kinsta DNS for this company."));
    return;
  }
  console.log(
    table(
      zones.map((z) => [z.name, z.is_active ? "active" : "inactive", z.site_id ?? "", z.id]),
      ["ZONE", "STATUS", "SITE", "ID"],
    ),
  );
}

export async function dnsRecordsCommand(
  client: KinstaClient,
  zoneQuery: string,
  opts: { type?: string; json?: boolean } = {},
): Promise<void> {
  const zone = await resolveZone(client, zoneQuery);
  let records = await client.listZoneRecords(zone.id);
  if (opts.type) {
    const type = opts.type.toUpperCase();
    records = records.filter((r) => r.type.toUpperCase() === type);
  }

  if (opts.json) {
    console.log(JSON.stringify({ zone: zone.name, dns_records: records }, null, 2));
    return;
  }
  console.log(pc.bold(zone.name) + pc.dim(` (${zone.id})`));
  if (records.length === 0) {
    console.log(pc.dim("  no records"));
    return;
  }
  printRecords(records);
}

export interface DnsWriteOptions {
  ttl?: number;
  noWait?: boolean;
}

/** Create a record that does not exist yet. An existing one is changed with `dns set`. */
export async function dnsAddCommand(
  client: KinstaClient,
  zoneQuery: string,
  type: string,
  name: string,
  values: string[],
  opts: DnsWriteOptions = {},
): Promise<void> {
  const zone = await resolveZone(client, zoneQuery);
  const recordType = type.toUpperCase();
  const fqdn = qualifyName(name, zone.name);
  assertInZone(fqdn, zone);
  if (values.length === 0) throw new DnsUsageError("Give at least one value.");

  const existing = findRecord(await client.listZoneRecords(zone.id), recordType, fqdn);
  if (existing) {
    throw new DnsUsageError(
      `${recordType} ${fqdn} already exists (${valuesOf(existing).join(", ")}). ` +
        `Use \`kinsta dns set\` to change its values.`,
    );
  }

  const record: ZoneRecord = {
    type: recordType,
    name: fqdn,
    ttl: opts.ttl ?? DEFAULT_TTL,
    resource_records: values.map((value) => ({ value: encodeValue(recordType, value) })),
  };
  console.log(pc.bold(zone.name) + `: add ${recordType} ${fqdn} → ${values.join(", ")}`);
  await settle(
    client,
    await client.createZoneRecord(zone.id, record),
    `added ${recordType} ${fqdn}`,
    opts.noWait,
  );
}

/**
 * Make an existing record hold exactly `values`. The API takes a diff, so the
 * current values are read first and only the difference is sent.
 */
export async function dnsSetCommand(
  client: KinstaClient,
  zoneQuery: string,
  type: string,
  name: string,
  values: string[],
  opts: DnsWriteOptions = {},
): Promise<void> {
  const zone = await resolveZone(client, zoneQuery);
  const recordType = type.toUpperCase();
  const fqdn = qualifyName(name, zone.name);
  assertInZone(fqdn, zone);
  if (values.length === 0) {
    throw new DnsUsageError("Give at least one value; remove a record with `kinsta dns rm`.");
  }

  const existing = findRecord(await client.listZoneRecords(zone.id), recordType, fqdn);
  if (!existing) {
    throw new DnsUsageError(`${recordType} ${fqdn} does not exist. Use \`kinsta dns add\`.`);
  }

  const current = valuesOf(existing);
  const wanted = [...new Set(values.map((v) => encodeValue(recordType, v)))];
  const added = wanted.filter((v) => !current.includes(v));
  const removed = current.filter((v) => !wanted.includes(v));
  const ttl = opts.ttl ?? existing.ttl;

  if (added.length === 0 && removed.length === 0 && ttl === existing.ttl) {
    console.log(pc.green("✓") + ` ${recordType} ${fqdn} already holds ${wanted.join(", ")}`);
    return;
  }

  console.log(pc.bold(zone.name) + `: ${recordType} ${fqdn}`);
  for (const v of removed) console.log(pc.red(`  - ${v}`));
  for (const v of added) console.log(pc.green(`  + ${v}`));
  if (ttl !== existing.ttl) console.log(pc.dim(`  ttl ${existing.ttl} → ${ttl}`));

  // Send the name as the API stored it (it keeps a trailing dot).
  const accepted = await client.updateZoneRecord(zone.id, {
    type: existing.type,
    name: existing.name,
    ttl,
    ...(added.length > 0 && { new_resource_records: added.map((value) => ({ value })) }),
    ...(removed.length > 0 && { removed_resource_records: removed.map((value) => ({ value })) }),
  });
  await settle(client, accepted, `updated ${recordType} ${fqdn}`, opts.noWait);
}

async function promptYes(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(question);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

/** Delete a record. Asks first unless `yes`; refuses outright without a TTY. */
export async function dnsRmCommand(
  client: KinstaClient,
  zoneQuery: string,
  type: string,
  name: string,
  opts: { yes?: boolean; noWait?: boolean; interactive?: boolean } = {},
): Promise<void> {
  const zone = await resolveZone(client, zoneQuery);
  const recordType = type.toUpperCase();
  const fqdn = qualifyName(name, zone.name);
  assertInZone(fqdn, zone);

  const existing = findRecord(await client.listZoneRecords(zone.id), recordType, fqdn);
  if (!existing) throw new DnsUsageError(`${recordType} ${fqdn} does not exist in ${zone.name}.`);

  console.log(pc.yellow("About to delete:"));
  printRecords([existing]);

  if (!opts.yes) {
    const interactive = opts.interactive ?? Boolean(process.stdin.isTTY);
    if (!interactive) throw new DnsUsageError("Refusing to delete without --yes (no TTY).");
    if (!(await promptYes("Delete this record? [y/N] "))) {
      throw new DnsUsageError("Aborted; nothing was deleted.");
    }
  }

  const accepted = await client.deleteZoneRecord(zone.id, {
    type: existing.type,
    name: existing.name,
  });
  await settle(client, accepted, `deleted ${recordType} ${fqdn}`, opts.noWait);
}
