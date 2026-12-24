import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { KinstaClient } from "../api.ts";
import { awaitOperation, OperationFailedError } from "../operation.ts";
import { Ssh2Runner, type SshRunner } from "../ssh.ts";
import type { Environment, Site } from "../types.ts";

interface UpgradeOptions {
  from?: string;
  staging?: boolean;
  apply?: boolean;
  wpsHideLogin?: boolean;
  verifyWordpress?: string;
  wordpressHost?: string;
  wpCliPrimaryUrl?: boolean;
  expectHome301?: string;
  woocommerce?: boolean;
  runner?: SshRunner;
  fetch?: typeof globalThis.fetch;
  pause?: (ms: number) => Promise<void>;
}

type UpgradePlan = UpgradeOptions & { from: "8.2" | "8.3" };

const target = "8.4";
const version = (env: Environment) => env.container_info?.php_engine_version;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

class UnconfirmedPhpChange extends Error {}

function isHostname(host: string) {
  return (
    host.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)
  );
}

// With --url, HTTP_HOST can make home_url() echo the requested host. Check
// both unfiltered database options as well as the URLs WordPress computes.
function checkPrimaryUrl(url: string) {
  return (
    "global $wpdb; if (is_multisite()) return; " +
    `$base="${url}"; ` +
    'foreach (["home","siteurl"] as $key) { ' +
    '$stored=$wpdb->get_var($wpdb->prepare("SELECT option_value FROM ".$wpdb->options." WHERE option_name=%s",$key)); ' +
    'if (!in_array($stored,[$base,$base."/"],true)) return; } ' +
    "if (untrailingslashit(site_url()) !== $base) return; "
  );
}

function aliasId(env: Environment, host: string) {
  const matches = env.domains?.filter((entry) => entry.name.toLowerCase() === host);
  return matches?.length === 1 ? matches[0]?.id : undefined;
}

function select(sites: Site[], domain: string, opts: UpgradePlan) {
  const source = opts.from;
  const kind = opts.staging ? "staging" : "live";
  const matches = sites.flatMap((site) =>
    site.environments
      .filter((e) => e.name === kind && e.primaryDomain?.name.toLowerCase() === domain)
      .map((env) => ({ site, env })),
  );
  const match = matches[0];
  if (!match || matches.length !== 1 || match.site.status !== "live" || match.env.is_blocked) {
    throw new Error(
      `${domain}: expected one available ${kind} environment with this exact primary domain`,
    );
  }
  const host = opts.wordpressHost;
  if (host) {
    const conflict = sites.some((site) =>
      site.environments.some(
        (env) =>
          env.primaryDomain?.name.toLowerCase() === host ||
          (env !== match.env && env.domains?.some((entry) => entry.name.toLowerCase() === host)),
      ),
    );
    if (conflict || !aliasId(match.env, host))
      throw new Error(
        "--wordpress-host must be an exact secondary domain unique to the selected environment",
      );
  }
  if (version(match.env) === "php" + target) return match;
  if (version(match.env) !== "php" + source) {
    throw new Error(`${domain}: expected PHP ${source}, found ${version(match.env) ?? "unknown"}`);
  }
  const wp = opts.verifyWordpress ?? match.env.wordpress_version ?? "";
  const parts = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(wp);
  if (!parts || Number(parts[1]) < 6 || (Number(parts[1]) === 6 && Number(parts[2]) < 7)) {
    throw new Error(`${domain}: check WordPress compatibility first (${wp || "unknown version"})`);
  }
  return match;
}

// Do not read or log the private login URL. Check the owning WordPress installation
// directly, including the version actually loaded by the admin bootstrap.
async function checkAdmin(
  client: KinstaClient,
  site: Site,
  env: Environment,
  opts: UpgradeOptions,
  want: string,
) {
  const root = env.web_root;
  if (!root || !/^\/www\/[\w-]+\/public\/?$/.test(root))
    throw new Error("Unexpected WordPress root");
  const { host, port, user } = await client.getSshConfig(site.id, env.id);
  const password = await client.getSshPassword(env.id);
  const runner = opts.runner ?? new Ssh2Runner();
  const label = opts.wpsHideLogin ? "WPS_OK" : "WP_OK";
  const primary = env.primaryDomain!.name;
  const url = opts.wpCliPrimaryUrl ? "https://" + primary.toLowerCase() : undefined;
  const home =
    opts.wordpressHost || url
      ? "untrailingslashit(home_url())"
      : "wp_parse_url(home_url(),PHP_URL_HOST)";
  const result = await runner.run(
    { host, port: Number(port), user, password },
    `cd ${root} && wp${url ? " --url=" + url : ""} --context=admin eval '` +
      (url ? checkPrimaryUrl(url) : "") +
      'require_once ABSPATH."wp-admin/includes/plugin.php"; ' +
      'if (is_admin() && (int)get_option("db_version") === $GLOBALS["wp_db_version"]' +
      (opts.wpsHideLogin ? ' && is_plugin_active("wps-hide-login/wps-hide-login.php")' : "") +
      ') printf("\\n' +
      label +
      ' %s %s %d.%d\\n",' +
      home +
      ',get_bloginfo("version"),PHP_MAJOR_VERSION,PHP_MINOR_VERSION);\'',
  );
  const expected = opts.wordpressHost ? "https://" + opts.wordpressHost : (url ?? primary);
  const marker = `${label} ${expected} ${opts.verifyWordpress ?? env.wordpress_version} ${want}`;
  if (result.code !== 0 || !result.stdout.split(/\r?\n/).includes(marker)) {
    throw new Error(
      "Could not verify the WordPress admin runtime, database version and login configuration",
    );
  }
}

async function checkProducts(res: Response) {
  const total = res.headers.get("x-wp-total") ?? "";
  const products: unknown = await res.json().catch(() => null);
  // A working empty catalog returns [] and a total of zero. Test one item otherwise.
  if (
    res.headers.get("x-kinsta-cache")?.toUpperCase() !== "BYPASS" ||
    !/^(0|[1-9]\d*)$/.test(total) ||
    !Array.isArray(products) ||
    products.length !== (total === "0" ? 0 : 1) ||
    products.some((item) => !Number.isSafeInteger(item?.id) || item.id <= 0)
  ) {
    throw new Error("Could not confirm an uncached WooCommerce product list");
  }
}

// A cached homepage alone can hide a fatal. Never follow redirects to another site.
async function probe(domain: string, opts: UpgradeOptions) {
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const strictHome = opts.wordpressHost || opts.wpCliPrimaryUrl;
  const titles: string[] = [];
  let bypassed = false;
  const paths = ["/", "/?kinstahealth=" + randomUUID(), "/wp-login.php"];
  if (opts.wpsHideLogin || strictHome) paths.push("/?rest_route=/&kinstahealth=" + randomUUID());
  const catalogPath = "/?rest_route=/wc/store/v1/products&per_page=1&kinstahealth=";
  if (opts.woocommerce) paths.push(catalogPath + randomUUID());
  for (const path of paths) {
    const res = await fetchImpl("https://" + domain + path, {
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
      headers: { "User-Agent": "kinsta-cli/health" },
    });
    if (path === "/") bypassed = res.headers.get("x-kinsta-cache")?.toUpperCase() === "BYPASS";
    const redirect = path === "/" && opts.expectHome301;
    const masked = opts.wpsHideLogin && path === "/wp-login.php";
    if (redirect || masked || res.status !== 200) {
      // A cloned stream can defer cancellation until the other reader finishes.
      void res.body?.cancel().catch(() => {});
      if (redirect) {
        if (res.status !== 301 || res.headers.get("location") !== redirect)
          throw new Error("Expected HTTP 301 to the specified homepage destination");
        continue;
      }
      if (!masked) throw new Error(`${path}: HTTP ${res.status}`);
      if (res.status !== 404)
        throw new Error(`Expected hidden login to return HTTP 404, got ${res.status}`);
      continue;
    }
    if (path.startsWith(catalogPath)) {
      await checkProducts(res);
      continue;
    }
    if (path.startsWith("/?rest_route=")) {
      const index = (await res.json()) as { home?: unknown; namespaces?: unknown } | null;
      if (
        res.headers.get("x-kinsta-cache")?.toUpperCase() !== "BYPASS" ||
        typeof index?.home !== "string" ||
        (strictHome
          ? ![`https://${domain}`, `https://${domain}/`].includes(index.home)
          : new URL(index.home).hostname !== domain) ||
        !Array.isArray(index.namespaces) ||
        !index.namespaces.includes("wp/v2")
      ) {
        throw new Error("Could not confirm uncached WordPress REST index for this domain");
      }
      continue;
    }
    const html = await res.text();
    // PHP can print diagnostics above an otherwise valid HTTP 200 page. A cache
    // hit and a cache-busted request can show different output.
    if (
      /<b>(?:Deprecated|Warning|Notice|(?:Fatal|Parse|Compile) error)<\/b>:[^\r\n]*? in <b>[^<\r\n]+<\/b> on line <b>\d+<\/b>/i.test(
        html,
      )
    ) {
      throw new Error(path + ": PHP diagnostic in page HTML");
    }
    const title = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim();
    if (
      !title ||
      !/<\/body>/i.test(html) ||
      /PHP (?:fatal|parse) error|There has been a critical error|id=["']error-page["']/i.test(
        html,
      ) ||
      (path === "/wp-login.php" && !/name=["']log["']/i.test(html))
    ) {
      throw new Error(`${path}: missing or unhealthy WordPress content`);
    }
    // Some domains still serve HTML after their traffic has moved away from Kinsta.
    if (
      path.includes("?") &&
      !/^(BYPASS|MISS|EXPIRED)$/i.test(res.headers.get("x-kinsta-cache") ?? "")
    ) {
      throw new Error("Could not confirm an uncached homepage via X-Kinsta-Cache");
    }
    titles.push(title);
  }
  return { titles, bypassed };
}

function assertNoNewErrors(before: string[], after: string[]) {
  const counts = new Map<string, number>();
  for (const line of before) counts.set(line, (counts.get(line) ?? 0) + 1);
  for (const line of after) {
    const n = counts.get(line) ?? 0;
    if (
      !n &&
      /(?:PHP )?(?:Fatal|Parse|Compile) error|Uncaught (?:TypeError|Error|Exception)/i.test(line)
    ) {
      throw new Error("New fatal error in the PHP log");
    }
    counts.set(line, n - 1);
  }
}

async function upgrade(client: KinstaClient, site: Site, env: Environment, opts: UpgradePlan) {
  const source = opts.from;
  const domain = env.primaryDomain!.name;
  const host = opts.wordpressHost ?? domain;
  const expectedAlias = opts.wordpressHost && aliasId(env, host);
  const pause = opts.pause ?? sleep;
  const optOut = env.is_opt_out_from_automatic_php_update;
  const strictHome = opts.wordpressHost || opts.wpCliPrimaryUrl;
  const verifyInstall = opts.verifyWordpress || opts.expectHome301 || strictHome;
  console.log(`${domain} (${env.name}) ${version(env)} → php${target}`);
  if (opts.wordpressHost) console.log(`WordPress host: ${host}`);
  if (version(env) === "php" + target) {
    console.log("Already at target");
    return;
  }
  async function current() {
    const fresh = (await client.listEnvironments(site.id)).find((e) => e.id === env.id);
    if (
      !fresh ||
      fresh.name !== env.name ||
      fresh.primaryDomain?.name !== domain ||
      (opts.wordpressHost && aliasId(fresh, host) !== expectedAlias) ||
      (fresh.wordpress_version !== env.wordpress_version &&
        (!opts.verifyWordpress || fresh.wordpress_version !== opts.verifyWordpress)) ||
      (verifyInstall && fresh.web_root !== env.web_root)
    )
      throw new Error("Environment changed during upgrade");
    return fresh;
  }
  async function waitForVersion(want: string) {
    for (let i = 0; i < 10; i++) {
      const latest = await current();
      if (!latest.is_blocked && version(latest) === "php" + want) return;
      await pause(3000);
    }
    throw new Error("Could not confirm PHP " + want);
  }
  const logs = () => client.getLogs(env.id, { lines: 500 });
  const health = async (want: string) => {
    if (strictHome) {
      await checkAdmin(client, site, env, opts, want);
      return probe(host, opts);
    }
    const result = await probe(domain, opts);
    if (opts.wpsHideLogin || verifyInstall) {
      await checkAdmin(client, site, env, opts, want);
    }
    return result;
  };
  const prior = await logs();
  const baseline = await health(source);
  function checkTitles(titles: string[]) {
    if (titles.some((t, j) => t !== baseline.titles[j]))
      throw new Error("Unexpected change in page titles");
  }
  const before = await logs();
  assertNoNewErrors(prior, before);
  const backups = await client.listBackups(env.id);
  if (!opts.apply) {
    console.log("Preflight passed. No changes. Use --apply to run.");
    return;
  }
  const tag = "php84-" + randomUUID().slice(0, 8);
  await awaitOperation(client, await client.createManualBackup(env.id, tag), "backup " + tag, {
    intervalMs: 5000,
    maxAttempts: 180,
  });
  const found = (await client.listBackups(env.id)).some(
    (b) => b.type === "manual" && b.note === tag && b.id && !backups.some((old) => old.id === b.id),
  );
  if (!found) throw new Error("New manual backup not confirmed. PHP unchanged.");
  const ready = await current();
  if (
    ready.is_blocked ||
    version(ready) !== "php" + source ||
    ready.is_opt_out_from_automatic_php_update !== optOut
  ) {
    throw new Error("Environment settings changed during backup");
  }
  // The API may still report the previous release after a WordPress update.
  // Check the installation again after the backup, before requesting a PHP switch.
  if (opts.expectHome301 || strictHome) {
    checkTitles((await health(source)).titles);
    assertNoNewErrors(before, await logs());
  } else if (verifyInstall) await checkAdmin(client, site, ready, opts, source);
  // A PHP job can report 500 while the environment is still locked and
  // switching versions. Only an observed lock permits this extra wait.
  async function waitForUnlock(want: string) {
    async function observe() {
      const state = await current();
      if (state.is_opt_out_from_automatic_php_update !== optOut)
        throw new Error("Automatic PHP update preference changed");
      return state;
    }
    if (!(await observe()).is_blocked) return false;
    console.warn(`${domain}: PHP operation reported 500. Waiting for the environment to unlock.`);
    let confirmed = false;
    for (let i = 0; i < 90; i++) {
      await pause(10_000);
      const state = await observe();
      if (state.is_blocked === false) {
        if (version(state) !== "php" + want) throw new Error("Could not confirm PHP " + want);
        if (confirmed) return true;
        confirmed = true;
      } else {
        confirmed = false;
      }
    }
    throw new Error("Could not confirm a stable, unlocked environment");
  }
  async function change(want: string) {
    const op = await client.setPhp(env.id, want, optOut);
    if (!op) throw new Error("No PHP operation ID");
    console.log(`PHP ${want} requested (${op})`);
    try {
      await awaitOperation(client, op, "PHP " + want, { intervalMs: 4000, maxAttempts: 90 });
    } catch (error) {
      if (!(error instanceof OperationFailedError) || error.status !== 500) throw error;
      try {
        if (await waitForUnlock(want)) return;
      } catch (check) {
        // A stale or ambiguous observation cannot authorize a rollback.
        throw new UnconfirmedPhpChange(`${message(error)}. ${message(check)}`, { cause: check });
      }
      throw error;
    }
    await waitForVersion(want);
  }
  async function verify(want: string, previous: string[]) {
    // Standard staging has no CDN/edge and normally bypasses page caching.
    // Kinsta accepts a purge in that case, then fails it asynchronously.
    const standard = env.name === "staging" && env.is_premium === false;
    const skipPurge = standard && baseline.bypassed;
    if (!skipPurge) {
      const purge = standard
        ? await client.clearCache(env.id)
        : await client.clearAllCaches(env.id);
      await awaitOperation(client, purge, "clear caches", { maxAttempts: 60 });
    }
    for (let i = 0; i < 3; i++) {
      try {
        const { titles, bypassed } = await health(want);
        if (skipPurge && !bypassed) throw new Error("Staging cache state changed");
        checkTitles(titles);
        break;
      } catch (error) {
        if (i === 2) throw error;
        await pause(4000);
      }
    }
    await pause(3000);
    assertNoNewErrors(previous, await logs());
    await waitForVersion(want);
    console.log(
      `${domain}: verified PHP ${want}, ${opts.expectHome301 ? "homepage 301" : "homepage"}, uncached homepage, ${opts.wpsHideLogin ? "hidden login status, REST index, WP-CLI admin runtime" : "login"}${opts.woocommerce ? ", WooCommerce product list" : ""} and new log entries`,
    );
  }
  try {
    await change(target);
    await verify(target, before);
  } catch (error) {
    // A failed operation can still have changed PHP. Check before issuing a compensating write.
    if (error instanceof UnconfirmedPhpChange)
      throw new Error(`${domain}: ${message(error)}. Recovery unconfirmed. Backup ${tag}`, {
        cause: error,
      });
    let status: string;
    try {
      const state = await current();
      if (state.is_blocked)
        throw new Error("Environment still busy. Check the pending operation.", { cause: error });
      if (version(state) === "php" + target) {
        console.error(`${domain}: ${message(error)}. Rolling back PHP.`);
        const rollbackLogs = await logs().catch(() => before);
        await change(source);
        await verify(source, rollbackLogs);
        status = "Rollback verified";
      } else if (version(state) === "php" + source) {
        status = "Source version still reported. Check any pending operation.";
      } else throw new Error("Unexpected PHP version", { cause: error });
    } catch (recovery) {
      throw new Error(
        `${domain}: ${message(error)}. Recovery unconfirmed: ${message(recovery)}. Backup ${tag}`,
        { cause: recovery },
      );
    }
    throw new Error(`${domain}: ${message(error)}. ${status}`, { cause: error });
  }
}

export async function phpUpgradeCommand(
  client: KinstaClient,
  domains: string[],
  opts: UpgradeOptions = {},
) {
  const from = opts.from ?? "8.2";
  if (from !== "8.2" && from !== "8.3") throw new Error("--from must be 8.2 or 8.3");
  const wordpressHost = opts.wordpressHost?.toLowerCase();
  if (wordpressHost !== undefined && (domains.length !== 1 || !isHostname(wordpressHost)))
    throw new Error("--wordpress-host requires a hostname and exactly one primary domain");
  if (opts.wpCliPrimaryUrl && (wordpressHost || domains.some((d) => !isHostname(d.toLowerCase()))))
    throw new Error("--wp-cli-primary-url requires primary hostnames without --wordpress-host");
  const destination = opts.expectHome301;
  if (destination !== undefined) {
    if (
      !/^https:\/\/[^/?#@]+\/[^?#]*$/.test(destination) ||
      !URL.canParse(destination) ||
      new URL(destination).href !== destination ||
      domains.some((d) => destination === `https://${d.toLowerCase()}/`) ||
      (wordpressHost && destination === `https://${wordpressHost}/`)
    )
      throw new Error(
        "--expect-home-301 requires a different canonical HTTPS URL with a path and no credentials, query or fragment",
      );
  }
  const plan: UpgradePlan = { ...opts, from, wordpressHost };
  const sites = await client.listSites();
  const entries = [...new Set(domains.map((d) => d.toLowerCase()))].map((d) =>
    select(sites, d, plan),
  );
  for (const { site, env } of entries) await upgrade(client, site, env, plan);
}
