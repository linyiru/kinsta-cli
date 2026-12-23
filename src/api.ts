import type {
  AcceptedResponse,
  AnalyticsResponse,
  DnsZone,
  DomainRecords,
  Environment,
  EnvironmentBackup,
  OperationStatus,
  Site,
  SiteDomain,
  SshConfig,
  UsageSummary,
  ZoneRecord,
  ZoneRecordUpdate,
} from "./types.ts";

export const DEFAULT_BASE_URL = "https://api.kinsta.com/v2";

export interface KinstaClientOptions {
  apiKey: string;
  companyId: string;
  baseUrl?: string;
  /** Injectable for testing; defaults to the global fetch. */
  fetch?: typeof globalThis.fetch;
  /** Max retries on rate-limit (429) responses. */
  maxRetries?: number;
  /** Base backoff in ms for rate-limit retries (exponential). */
  baseDelayMs?: number;
  /** Sleep implementation (injectable for testing). */
  sleep?: (ms: number) => Promise<void>;
}

export class KinstaApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
    message: string,
  ) {
    super(message);
    this.name = "KinstaApiError";
  }
}

interface RequestOptions {
  method?: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
}

const RATE_LIMIT_HINT = "too many requests";

function isRateLimited(status: number, body: unknown): boolean {
  if (status === 429) return true;
  const message =
    body && typeof body === "object" && "message" in body
      ? String((body as { message: unknown }).message)
      : "";
  return message.toLowerCase().includes(RATE_LIMIT_HINT);
}

function extractMessage(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && "message" in body) {
    const m = (body as { message: unknown }).message;
    if (typeof m === "string" && m.length > 0) return m;
  }
  return fallback;
}

/**
 * Thin, dependency-free client over the Kinsta REST API.
 *
 * Requests are serialized through an internal promise chain and retried with
 * exponential backoff whenever the API signals rate limiting, since Kinsta
 * aggressively throttles bursty parallel calls.
 */
export class KinstaClient {
  private readonly apiKey: string;
  private readonly companyId: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: KinstaClientOptions) {
    this.apiKey = options.apiKey;
    this.companyId = options.companyId;
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.maxRetries = options.maxRetries ?? 5;
    this.baseDelayMs = options.baseDelayMs ?? 1000;
    this.sleep =
      options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    // Serialize all API calls to avoid tripping Kinsta's burst rate limiter.
    const run = this.queue.then(() => this.execute<T>(path, options));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async execute<T>(path: string, options: RequestOptions): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";

    let lastError: KinstaApiError | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let response: Response;
      let text: string;
      try {
        response = await this.fetchImpl(url, {
          method: options.method ?? "GET",
          headers,
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
        });
        text = await response.text();
      } catch (error) {
        // A dropped read may be repeated. A write may already have landed.
        if (
          (options.method ?? "GET") !== "GET" ||
          !(error instanceof TypeError) ||
          attempt >= Math.min(this.maxRetries, 2)
        )
          throw error;
        await this.sleep(this.baseDelayMs * 2 ** attempt);
        continue;
      }
      let body: unknown = undefined;
      if (text.length > 0) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }

      if (isRateLimited(response.status, body)) {
        lastError = new KinstaApiError(response.status, body, "Kinsta API rate limit hit");
        if (attempt < this.maxRetries) {
          await this.sleep(this.baseDelayMs * 2 ** attempt);
          continue;
        }
        throw lastError;
      }

      if (!response.ok) {
        throw new KinstaApiError(
          response.status,
          body,
          extractMessage(body, `Kinsta API request failed (${response.status})`),
        );
      }

      return body as T;
    }

    throw lastError ?? new KinstaApiError(0, undefined, "Kinsta API request failed");
  }

  /** GET /sites — all sites for the configured company, with environments. */
  async listSites(): Promise<Site[]> {
    const data = await this.request<{ company: { sites: Site[] } }>("/sites", {
      query: { company: this.companyId, include_environments: true },
    });
    return data.company?.sites ?? [];
  }

  /** GET /sites/{site_id}/environments — environments for a single site. */
  async listEnvironments(siteId: string): Promise<Environment[]> {
    const data = await this.request<{ site: { environments: Environment[] } }>(
      `/sites/${siteId}/environments`,
    );
    return data.site?.environments ?? [];
  }

  /** GET /sites/{site_id} — a single site, used to re-verify identity before destructive work. */
  async getSite(siteId: string): Promise<Site> {
    const data = await this.request<{ site: Site }>(`/sites/${siteId}`);
    return data.site;
  }

  /**
   * DELETE /sites/{site_id} — permanently deletes a site and every environment.
   * The API answers 202 with an operation id; the site lingers in `status:
   * deleting` until that operation finishes.
   */
  async deleteSite(siteId: string): Promise<string> {
    const data = await this.request<{ operation_id: string }>(`/sites/${siteId}`, {
      method: "DELETE",
    });
    return data.operation_id;
  }

  /**
   * POST /sites/clone — copies an environment into a brand-new site. The
   * response carries only an operation id; the new site's id is found by its
   * display name once the operation finishes.
   */
  async cloneSite(sourceEnvId: string, displayName: string): Promise<string> {
    const data = await this.request<{ operation_id: string }>("/sites/clone", {
      method: "POST",
      body: { company: this.companyId, display_name: displayName, source_env_id: sourceEnvId },
    });
    return data.operation_id;
  }

  /** POST /sites/environments/{env_id}/manual-backups */
  async createManualBackup(envId: string, tag = ""): Promise<string> {
    const data = await this.request<{ operation_id: string }>(
      `/sites/environments/${envId}/manual-backups`,
      { method: "POST", body: { tag } },
    );
    return data.operation_id;
  }

  async listBackups(envId: string): Promise<EnvironmentBackup[]> {
    const data = await this.request<{ environment: { backups: EnvironmentBackup[] } }>(
      `/sites/environments/${envId}/backups`,
    );
    return data.environment.backups;
  }

  async setPhp(envId: string, version: string, optOut?: boolean | null): Promise<string> {
    const data = await this.request<{ operation_id: string }>("/sites/tools/modify-php-version", {
      method: "PUT",
      body: {
        environment_id: envId,
        php_version: version,
        is_opt_out_from_automatic_php_update: optOut ?? undefined,
      },
    });
    return data.operation_id;
  }

  async clearAllCaches(envId: string): Promise<string> {
    const data = await this.request<{ operation_id: string }>(
      `/sites/environments/${envId}/clear-all-cache`,
      { method: "POST" },
    );
    return data.operation_id;
  }

  /** GET /sites/environments/{env_id}/domains */
  async listSiteDomains(envId: string): Promise<SiteDomain[]> {
    const data = await this.request<{ environment: { site_domains: SiteDomain[] } }>(
      `/sites/environments/${envId}/domains`,
    );
    return data.environment?.site_domains ?? [];
  }

  /**
   * POST /sites/environments/{env_id}/domains — adds one domain without a
   * wildcard. The API refuses `add_with_www_subdomain` on a wildcardless
   * domain, so a www host is added as a domain of its own.
   */
  async addSiteDomain(envId: string, domainName: string): Promise<string> {
    const data = await this.request<{ operation_id: string }>(
      `/sites/environments/${envId}/domains`,
      { method: "POST", body: { domain_name: domainName, is_wildcardless: true } },
    );
    return data.operation_id;
  }

  /** GET /sites/environments/domains/{site_domain_id}/verification-records */
  async getDomainRecords(siteDomainId: string): Promise<DomainRecords> {
    const data = await this.request<{ site_domain: DomainRecords }>(
      `/sites/environments/domains/${siteDomainId}/verification-records`,
    );
    return {
      verification_records: data.site_domain?.verification_records ?? [],
      pointing_records: data.site_domain?.pointing_records ?? [],
    };
  }

  /** PUT /sites/environments/{env_id}/change-primary-domain */
  async changePrimaryDomain(
    envId: string,
    siteDomainId: string,
    runSearchAndReplace: boolean,
  ): Promise<string> {
    const data = await this.request<{ operation_id: string }>(
      `/sites/environments/${envId}/change-primary-domain`,
      {
        method: "PUT",
        body: { domain_id: siteDomainId, run_search_and_replace: runSearchAndReplace },
      },
    );
    return data.operation_id;
  }

  /** GET /domains — the company's zones on Kinsta DNS. */
  async listDnsZones(): Promise<DnsZone[]> {
    const data = await this.request<{ company: { domains: DnsZone[] } }>("/domains", {
      query: { company: this.companyId },
    });
    return data.company?.domains ?? [];
  }

  /** GET /domains/{domain_id}/dns-records */
  async listZoneRecords(zoneId: string): Promise<ZoneRecord[]> {
    const data = await this.request<{ domain: { dns_records: ZoneRecord[] } }>(
      `/domains/${zoneId}/dns-records`,
    );
    return data.domain?.dns_records ?? [];
  }

  /** POST /domains/{domain_id}/dns-records */
  async createZoneRecord(zoneId: string, record: ZoneRecord): Promise<AcceptedResponse> {
    return this.request<AcceptedResponse>(`/domains/${zoneId}/dns-records`, {
      method: "POST",
      body: record,
    });
  }

  /** PUT /domains/{domain_id}/dns-records — adds and removes values of one record. */
  async updateZoneRecord(zoneId: string, update: ZoneRecordUpdate): Promise<AcceptedResponse> {
    return this.request<AcceptedResponse>(`/domains/${zoneId}/dns-records`, {
      method: "PUT",
      body: update,
    });
  }

  /** DELETE /domains/{domain_id}/dns-records — the record is named in the body. */
  async deleteZoneRecord(
    zoneId: string,
    record: { type: string; name: string },
  ): Promise<AcceptedResponse> {
    return this.request<AcceptedResponse>(`/domains/${zoneId}/dns-records`, {
      method: "DELETE",
      body: record,
    });
  }

  /** GET /sites/{site_id}/environments/{env_id}/ssh/config */
  async getSshConfig(siteId: string, envId: string): Promise<SshConfig> {
    const data = await this.request<SshConfig & { environment?: SshConfig }>(
      `/sites/${siteId}/environments/${envId}/ssh/config`,
    );
    // The API returns the config flat; older/other shapes wrap it in `environment`.
    return data.environment ?? data;
  }

  /** GET /sites/environments/{env_id}/ssh/password — the real SFTP/SSH password. */
  async getSshPassword(envId: string): Promise<string> {
    const data = await this.request<{ environment: { sftp_password: string } }>(
      `/sites/environments/${envId}/ssh/password`,
    );
    return data.environment.sftp_password;
  }

  /** POST /sites/tools/clear-cache — clears the site (page) cache. */
  async clearCache(envId: string): Promise<string> {
    const data = await this.request<{ operation_id: string }>("/sites/tools/clear-cache", {
      method: "POST",
      body: { environment_id: envId },
    });
    return data.operation_id;
  }

  /** POST /sites/cdn/clear-cache — clears the CDN cache (needs cdn_cache_id). */
  async clearCdnCache(envId: string, cdnCacheId: string): Promise<string> {
    const data = await this.request<{ operation_id: string }>("/sites/cdn/clear-cache", {
      method: "POST",
      body: { environment_id: envId, cdn_cache_id: cdnCacheId },
    });
    return data.operation_id;
  }

  /** POST /sites/edge-caching/clear — clears Kinsta edge cache. */
  async clearEdgeCache(envId: string, clearSubdirectories = true): Promise<string> {
    const data = await this.request<{ operation_id: string }>("/sites/edge-caching/clear", {
      method: "POST",
      body: { environment_id: envId, clear_subdirectories: clearSubdirectories },
    });
    return data.operation_id;
  }

  /** POST /sites/tools/restart-php — restarts PHP (clears OPcache). */
  async restartPhp(envId: string): Promise<string> {
    const data = await this.request<{ operation_id: string }>("/sites/tools/restart-php", {
      method: "POST",
      body: { environment_id: envId },
    });
    return data.operation_id;
  }

  /**
   * GET /sites/environments/{env_id}/logs — returns log lines (newest last).
   * `fileName` is one of error | access | kinsta-cache-perf.
   */
  async getLogs(
    envId: string,
    opts: {
      fileName?: "error" | "access" | "kinsta-cache-perf";
      lines?: number;
      search?: string;
    } = {},
  ): Promise<string[]> {
    const data = await this.request<{
      environment: { container_info: { logs: string } };
    }>(`/sites/environments/${envId}/logs`, {
      query: {
        file_name: opts.fileName ?? "error",
        lines: opts.lines ?? 1000,
        search: opts.search,
      },
    });
    const raw = data.environment?.container_info?.logs;
    if (typeof raw !== "string") throw new Error("Missing log data in Kinsta response");
    return raw.split("\n").filter((line) => line.trim().length > 0);
  }

  /**
   * GET /sites/environments/{env_id}/analytics/{metric} — traffic analytics.
   * `range` is either `{ time_span }` or a custom `{ from, to }` window.
   */
  async getAnalytics<T>(
    envId: string,
    metric: string,
    range: Record<string, string> = {},
  ): Promise<AnalyticsResponse<T>> {
    const data = await this.request<{
      analytics: { analytics_response: AnalyticsResponse<T> };
    }>(`/sites/environments/${envId}/analytics/${metric}`, {
      query: { company_id: this.companyId, ...range },
    });
    return data.analytics?.analytics_response ?? { key: "", data: [] };
  }

  /** GET /sites/{site_id}/usage/{kind}/this-month — metered plan usage. */
  async getUsage(siteId: string): Promise<UsageSummary> {
    const [visits, bandwidth, cdn] = await Promise.all([
      this.request<{ site: { this_month_usage?: { visits?: number } } }>(
        `/sites/${siteId}/usage/visits/this-month`,
      ),
      this.request<{ site: { this_month_usage?: { bandwidth?: number } } }>(
        `/sites/${siteId}/usage/bandwidth/this-month`,
      ),
      this.request<{ site: { this_month_cdn_usage?: { bandwidth?: number } } }>(
        `/sites/${siteId}/usage/cdn-bandwidth/this-month`,
      ),
    ]);
    return {
      visits: visits.site?.this_month_usage?.visits ?? 0,
      bandwidth: bandwidth.site?.this_month_usage?.bandwidth ?? 0,
      cdnBandwidth: cdn.site?.this_month_cdn_usage?.bandwidth ?? 0,
    };
  }

  /**
   * POST /sites/environments/{env_id}/run-wp-cli-command — runs a single
   * `wp ...` command asynchronously and returns its operation id. The API does
   * not return command output; poll {@link waitForOperation} for completion.
   */
  async runWpCli(envId: string, wpCommand: string): Promise<string> {
    const data = await this.request<{ operation_id: string }>(
      `/sites/environments/${envId}/run-wp-cli-command`,
      { method: "POST", body: { wp_command: wpCommand } },
    );
    return data.operation_id;
  }

  /** GET /operations/{operation_id} — status 202 means still in progress. */
  async getOperation(operationId: string): Promise<OperationStatus> {
    return this.request<OperationStatus>(`/operations/${operationId}`);
  }

  /**
   * Poll an operation until it leaves the in-progress (202) state or attempts
   * are exhausted. A missing status, temporary gateway failure or dropped
   * connection counts against the same poll budget.
   */
  async waitForOperation(
    operationId: string,
    opts: { intervalMs?: number; maxAttempts?: number } = {},
  ): Promise<OperationStatus & { timedOut: boolean }> {
    const intervalMs = opts.intervalMs ?? 3000;
    const maxAttempts = opts.maxAttempts ?? 40;
    let last: OperationStatus = { status: 202, message: "Operation in progress" };
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        last = await this.getOperation(operationId);
      } catch (err) {
        // Only repeat the status read. A failed poll can arrive while the
        // original change is still running. A returned operation status
        // (including a failure) is handled below.
        if (
          (err instanceof KinstaApiError && [404, 502, 503, 504].includes(err.status)) ||
          err instanceof TypeError
        ) {
          await this.sleep(intervalMs);
          continue;
        }
        throw err;
      }
      if (last.status !== 202) return { ...last, timedOut: false };
      await this.sleep(intervalMs);
    }
    return { ...last, timedOut: true };
  }
}
