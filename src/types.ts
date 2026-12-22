export interface Domain {
  id: string;
  name: string;
  type: string;
}

export interface SshConnection {
  ssh_port: string;
  ssh_ip: { external_ip: string };
}

export interface ContainerInfo {
  id: string;
  php_engine_version: string;
}

export interface Environment {
  id: string;
  name: string;
  display_name: string;
  is_premium?: boolean;
  is_blocked?: boolean;
  is_opt_out_from_automatic_php_update?: boolean | null;
  id_edge_cache?: string;
  cdn_cache_id?: string;
  web_root?: string;
  wordpress_version?: string;
  domains?: Domain[];
  primaryDomain?: Domain | null;
  ssh_connection?: SshConnection;
  container_info?: ContainerInfo;
}

export interface Site {
  id: string;
  name: string;
  display_name: string;
  status?: string;
  environments: Environment[];
}

export interface EnvironmentBackup {
  id: string;
  type: string;
  note?: string;
  created_at: number;
}

/** Response of GET /sites/{site_id}/environments/{env_id}/ssh/config */
export interface SshConfig {
  name: string;
  host: string;
  port: string;
  user: string;
  ssh_command: string;
}

/** How a query matched the site it resolved to. */
export type MatchKind = "exact" | "substring";

/** A site paired with the environment we operate on (usually the live env). */
export interface ResolvedSite {
  site: Site;
  env: Environment;
  /**
   * Whether the query matched name/display name/domain outright, or only as a
   * substring. Destructive commands refuse the latter.
   */
  matchKind: MatchKind;
}

/** Generic wrapper returned by the `analytics/*` endpoints. */
export interface AnalyticsResponse<T> {
  key: string;
  data: T[];
}

export interface AnalyticsPoint {
  key: string;
  value: string;
}

/** visits / bandwidth / cdn-bandwidth / diskspace shape. */
export interface AnalyticsSeries {
  name: string;
  total: number;
  dataset: AnalyticsPoint[];
}

/** top-countries / cities / referrers / browsers / uas / asns / hosts shape. */
export interface AnalyticsTopEntry {
  name: string;
  views: string;
}

/** top-client-ips shape (ip/value rather than name/views). */
export interface AnalyticsTopIpEntry {
  ip: string;
  value: string;
}

/** response-codes shape. */
export interface AnalyticsResponseCodeEntry {
  response_code: string;
  data: AnalyticsPoint[];
}

/** visits-dispersion shape (device split over time). */
export interface AnalyticsDispersionEntry {
  name: string;
  dataset: { date: string; percent: string }[];
}

/** This-month plan usage across the three metered dimensions. */
export interface UsageSummary {
  visits: number;
  bandwidth: number;
  cdnBandwidth: number;
}

/** An entry of GET /sites/environments/{env_id}/domains. */
export interface SiteDomain {
  id: string;
  name: string;
  uses_cloudflare_dns: boolean;
}

/** A DNS record Kinsta asks for, to verify or to point a site domain. */
export interface DnsRecord {
  name: string;
  value: string;
  type: string;
}

/** Response of GET /sites/environments/domains/{site_domain_id}/verification-records */
export interface DomainRecords {
  verification_records: DnsRecord[];
  pointing_records: DnsRecord[];
}

/** A zone hosted on Kinsta DNS: an entry of GET /domains. */
export interface DnsZone {
  id: string;
  name: string;
  site_id: string | null;
  is_active: boolean;
}

/** A record of a Kinsta DNS zone. `name` is fully qualified. */
export interface ZoneRecord {
  type: string;
  name: string;
  ttl: number;
  resource_records: { value: string }[];
}

/** Body of PUT /domains/{domain_id}/dns-records: a diff of one record's values. */
export interface ZoneRecordUpdate {
  type: string;
  name: string;
  ttl?: number;
  new_resource_records?: { value: string }[];
  removed_resource_records?: { value: string }[];
}

/** The 202 a DNS write answers with. `operation_id` is optional in the spec. */
export interface AcceptedResponse {
  operation_id?: string;
  message: string;
  status: number;
}

/** Response of GET /operations/{operation_id} (status 202 = still running). */
export interface OperationStatus {
  status: number;
  message: string;
  /** On failure, the real reason; `message` is then a generic "Operation failed!". */
  data?: { message?: string } | null;
}
