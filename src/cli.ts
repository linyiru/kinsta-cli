import pkg from "../package.json" with { type: "json" };
import { Command } from "commander";
import pc from "picocolors";
import { KinstaApiError, KinstaClient } from "./api.ts";
import type { HealthCategory } from "./analyze.ts";
import { METRIC_NAMES, UnknownMetricError } from "./analytics.ts";
import { analyticsCommand, AnalyticsUsageError } from "./commands/analytics.ts";
import { backupCreateCommand } from "./commands/backup.ts";
import { cacheClearCommand } from "./commands/cache.ts";
import { CloneError, cloneSiteCommand } from "./commands/clone.ts";
import { diagnoseCommand } from "./commands/diagnose.ts";
import {
  dnsAddCommand,
  dnsRecordsCommand,
  dnsRmCommand,
  dnsSetCommand,
  DnsUsageError,
  dnsZonesCommand,
  parseTtl,
} from "./commands/dns.ts";
import {
  domainAddCommand,
  domainListCommand,
  DomainNotFoundError,
  domainPrimaryCommand,
  domainRecordsCommand,
} from "./commands/domain.ts";
import { fixWpRocketCommand } from "./commands/fix.ts";
import { healthCommand } from "./commands/health.ts";
import { deleteSiteCommand } from "./commands/delete.ts";
import { phpRestartCommand } from "./commands/php.ts";
import { phpUpgradeCommand } from "./commands/php-upgrade.ts";
import { sitesCommand } from "./commands/sites.ts";
import { sshCommand } from "./commands/ssh.ts";
import { wpCliCommand } from "./commands/wp.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { OperationFailedError } from "./operation.ts";
import { SiteResolutionError } from "./resolve.ts";
import { WpCommandError } from "./wpcli.ts";

// Bundled by rolldown, so this is inlined at build time and cannot drift.
const VERSION: string = pkg.version;

function createClient(): KinstaClient {
  return new KinstaClient(loadConfig());
}

function handleError(err: unknown): never {
  if (err instanceof ConfigError) {
    console.error(pc.red(err.message));
    process.exit(2);
  }
  if (err instanceof SiteResolutionError) {
    console.error(pc.red(err.message));
    for (const site of err.matches) console.error(pc.dim(`  - ${site.name}`));
    process.exit(2);
  }
  if (err instanceof UnknownMetricError || err instanceof AnalyticsUsageError) {
    console.error(pc.red(err.message));
    process.exit(2);
  }
  if (
    err instanceof CloneError ||
    err instanceof DomainNotFoundError ||
    err instanceof DnsUsageError
  ) {
    console.error(pc.red(err.message));
    process.exit(2);
  }
  if (err instanceof OperationFailedError) {
    console.error(pc.red(err.message));
    process.exit(1);
  }
  if (err instanceof WpCommandError) {
    console.error(pc.red(err.message));
    process.exit(2);
  }
  if (err instanceof KinstaApiError) {
    console.error(pc.red(`Kinsta API error ${err.status}: ${err.message}`));
    process.exit(1);
  }
  console.error(pc.red(err instanceof Error ? err.message : String(err)));
  process.exit(1);
}

function buildProgram(): Command {
  const program = new Command();
  program
    .name("kinsta")
    .description("Unofficial CLI for managing Kinsta-hosted WordPress sites.")
    .version(VERSION);

  program
    .command("sites")
    .description("List all sites (name, primary domain, status, PHP, live env id)")
    .option("--json", "output raw JSON")
    .action(async (opts: { json?: boolean }) => {
      await sitesCommand(createClient(), opts);
    });

  program
    .command("health")
    .description("Bulk homepage health check (cache-busted) across all sites")
    .option("--json", "output raw JSON")
    .option("--only <category>", "filter by category: ok|server_error|forbidden|unreachable|other")
    .option("-c, --concurrency <n>", "parallel requests", (v) => Number(v))
    .action(async (opts: { json?: boolean; only?: HealthCategory; concurrency?: number }) => {
      await healthCommand(createClient(), opts);
    });

  program
    .command("analytics")
    .argument("[site]", "site name or domain (omit with --all)")
    .description("Traffic & usage analytics for a site (visits, bandwidth, top-N, etc.)")
    .option("-m, --metric <name...>", `metric(s): ${METRIC_NAMES.join(", ")}, or "all"`)
    .option("-s, --span <span>", "time span: 24_hours|7_days|30_days|60_days", "7_days")
    .option("--from <date>", "custom range start (YYYY-MM-DD); requires --to")
    .option("--to <date>", "custom range end (YYYY-MM-DD); requires --from")
    .option("-n, --top <n>", "rows to show for top-N metrics", (v) => Number(v))
    .option("--json", "output raw JSON")
    .option("--all", "run across every site (compact per-site summary)")
    .action(
      async (
        site: string | undefined,
        opts: {
          metric?: string[];
          span?: string;
          from?: string;
          to?: string;
          top?: number;
          json?: boolean;
          all?: boolean;
        },
      ) => {
        await analyticsCommand(createClient(), site, opts);
      },
    );

  program
    .command("diagnose")
    .argument("<site>", "site name or domain")
    .description("Read the error log and identify the likely cause of a fatal")
    .option("--lines <n>", "log lines to scan", (v) => Number(v))
    .action(async (site: string, opts: { lines?: number }) => {
      await diagnoseCommand(createClient(), site, opts);
    });

  const cache = program.command("cache").description("Cache operations");
  cache
    .command("clear")
    .argument("<site>", "site name or domain")
    .description("Clear the site cache (optionally CDN and edge cache)")
    .option("--cdn", "also clear the CDN cache")
    .option("--edge", "also clear the edge cache")
    .action(async (site: string, opts: { cdn?: boolean; edge?: boolean }) => {
      await cacheClearCommand(createClient(), site, opts);
    });

  const php = program.command("php").description("PHP operations");
  php
    .command("upgrade")
    .argument("<domains...>", "exact primary domains, processed in order")
    .description("Preflight PHP 8.2 to 8.4, optionally apply with backup and rollback")
    .option("--staging", "target staging domains only")
    .option("--apply", "create a backup, upgrade and verify each environment")
    .action(async (domains: string[], opts: { staging?: boolean; apply?: boolean }) => {
      await phpUpgradeCommand(createClient(), domains, opts);
    });
  php
    .command("restart")
    .argument("<site>", "site name or domain")
    .description("Restart PHP (clears OPcache)")
    .action(async (site: string) => {
      await phpRestartCommand(createClient(), site);
    });

  const backup = program.command("backup").description("Backup operations");
  backup
    .command("create")
    .argument("<site>", "site name or domain")
    .description("Create a manual backup of the live environment")
    .option("--tag <tag>", "label shown in MyKinsta")
    .option("--no-wait", "return once the API accepts the request")
    .action(async (site: string, opts: { tag?: string; wait?: boolean }) => {
      await backupCreateCommand(createClient(), site, {
        tag: opts.tag,
        noWait: opts.wait === false,
      });
    });

  program
    .command("clone")
    .argument("<site>", "exact site name, display name, or domain to copy")
    .description("Clone a site's live environment into a new site")
    .requiredOption("--name <display-name>", "display name of the new site")
    .option("--no-wait", "return once the API accepts the request")
    .action(async (site: string, opts: { name: string; wait?: boolean }) => {
      await cloneSiteCommand(createClient(), site, {
        name: opts.name,
        noWait: opts.wait === false,
      });
    });

  const domain = program.command("domain").description("Site domain operations");
  domain
    .command("list")
    .argument("<site>", "site name or domain")
    .description("List the live environment's domains")
    .option("--json", "output raw JSON")
    .action(async (site: string, opts: { json?: boolean }) => {
      await domainListCommand(createClient(), site, opts);
    });
  domain
    .command("add")
    .argument("<site>", "site name or domain")
    .argument("<domain...>", "domain(s) to add; add www.<domain> as its own entry")
    .description("Add domain(s) and print the DNS records to set")
    .option("--no-wait", "return once the API accepts each request")
    .action(async (site: string, domains: string[], opts: { wait?: boolean }) => {
      await domainAddCommand(createClient(), site, domains, { noWait: opts.wait === false });
    });
  domain
    .command("records")
    .argument("<site>", "site name or domain")
    .argument("<domain>", "a domain already added to the site")
    .description("Show the verification and pointing DNS records for a domain")
    .option("--json", "output raw JSON")
    .action(async (site: string, name: string, opts: { json?: boolean }) => {
      await domainRecordsCommand(createClient(), site, name, opts);
    });
  domain
    .command("primary")
    .argument("<site>", "site name or domain")
    .argument("<domain>", "a verified domain of the site")
    .description("Make a domain primary (search-replaces the old URL by default)")
    .option("--no-search-replace", "keep the old URL in the database")
    .option("--no-wait", "return once the API accepts the request")
    .action(
      async (site: string, name: string, opts: { searchReplace?: boolean; wait?: boolean }) => {
        await domainPrimaryCommand(createClient(), site, name, {
          searchReplace: opts.searchReplace,
          noWait: opts.wait === false,
        });
      },
    );

  const dns = program.command("dns").description("Kinsta DNS zone records");
  dns
    .command("zones")
    .description("List the company's zones on Kinsta DNS")
    .option("--json", "output raw JSON")
    .action(async (opts: { json?: boolean }) => {
      await dnsZonesCommand(createClient(), opts);
    });
  dns
    .command("records")
    .argument("<zone>", "zone name or id")
    .description("List a zone's records")
    .option("-t, --type <type>", "only records of this type (A, CNAME, TXT, ...)")
    .option("--json", "output raw JSON")
    .action(async (zone: string, opts: { type?: string; json?: boolean }) => {
      await dnsRecordsCommand(createClient(), zone, opts);
    });
  dns
    .command("add")
    .argument("<zone>", "zone name or id")
    .argument("<type>", "record type (A, AAAA, CNAME, MX, TXT, ...)")
    .argument("<name>", "@ for the apex, a label relative to the zone, or an FQDN")
    .argument("<value...>", "one or more values; quote values with spaces")
    .description("Create a record that does not exist yet")
    .option("--ttl <seconds>", `TTL in seconds (default 3600, min 300)`)
    .option("--no-wait", "return once the API accepts the request")
    .action(
      async (
        zone: string,
        type: string,
        name: string,
        values: string[],
        opts: { ttl?: string; wait?: boolean },
      ) => {
        await dnsAddCommand(createClient(), zone, type, name, values, {
          ttl: parseTtl(opts.ttl),
          noWait: opts.wait === false,
        });
      },
    );
  dns
    .command("set")
    .argument("<zone>", "zone name or id")
    .argument("<type>", "record type")
    .argument("<name>", "@ for the apex, a label relative to the zone, or an FQDN")
    .argument("<value...>", "the complete set of values the record should hold")
    .description("Replace an existing record's values (and optionally its TTL)")
    .option("--ttl <seconds>", "new TTL in seconds (min 300); kept if omitted")
    .option("--no-wait", "return once the API accepts the request")
    .action(
      async (
        zone: string,
        type: string,
        name: string,
        values: string[],
        opts: { ttl?: string; wait?: boolean },
      ) => {
        await dnsSetCommand(createClient(), zone, type, name, values, {
          ttl: parseTtl(opts.ttl),
          noWait: opts.wait === false,
        });
      },
    );
  dns
    .command("rm")
    .argument("<zone>", "zone name or id")
    .argument("<type>", "record type")
    .argument("<name>", "@ for the apex, a label relative to the zone, or an FQDN")
    .description("Delete a record (asks first; --yes to skip)")
    .option("-y, --yes", "delete without asking")
    .option("--no-wait", "return once the API accepts the request")
    .action(
      async (zone: string, type: string, name: string, opts: { yes?: boolean; wait?: boolean }) => {
        await dnsRmCommand(createClient(), zone, type, name, {
          yes: opts.yes,
          noWait: opts.wait === false,
        });
      },
    );

  const del = program.command("delete").description("Destructive operations");
  del
    .command("site")
    .argument("<site>", "exact site name, display name, or domain")
    .description("Permanently delete a site and all of its environments")
    .option("--confirm <name>", "site name, for non-interactive confirmation")
    .option("--dry-run", "show what would be deleted and exit")
    .option("--no-wait", "return once the API accepts the request")
    .action(async (site: string, opts: { confirm?: string; dryRun?: boolean; wait?: boolean }) => {
      await deleteSiteCommand(createClient(), site, {
        confirm: opts.confirm,
        dryRun: opts.dryRun,
        noWait: opts.wait === false,
      });
    });

  program
    .command("ssh")
    .argument("<site>", "site name or domain")
    .description("Open an SSH shell, run a command, or print connection info")
    .option("--info", "print connection details instead of connecting")
    .option("--exec <cmd>", "run a single command and print its output")
    .action(async (site: string, opts: { info?: boolean; exec?: string }) => {
      process.exitCode = await sshCommand(createClient(), site, opts);
    });

  program
    .command("wp")
    .argument("<site>", "site name or domain")
    .argument("<command...>", 'WP-CLI command, e.g. "core version" or wp core version')
    .description("Run a single WP-CLI command via the Kinsta API (no SSH)")
    .option("--wait", "poll the operation until it finishes")
    .option("--json", "output JSON")
    .action(async (site: string, command: string[], opts: { wait?: boolean; json?: boolean }) => {
      const joined = command.join(" ").trim();
      const wpCommand = joined.startsWith("wp ") || joined === "wp" ? joined : `wp ${joined}`;
      await wpCliCommand(createClient(), site, wpCommand, opts);
    });

  const fix = program.command("fix").description("Automated remediations");
  fix
    .command("wp-rocket")
    .argument("[site]", "site name or domain (omit with --all)")
    .description("Deactivate the wp-rocket PHP 8 fatal, restart PHP, clear cache")
    .option("--all", "scan and fix every affected site")
    .option("--dry-run", "report what would change without making changes")
    .option("--force", "fix even if no wp-rocket fatal is detected")
    .option("--ssh", "remediate over SSH instead of the Kinsta API")
    .option("--wait", "wait for each API operation to finish before verifying")
    .action(
      async (
        site: string | undefined,
        opts: {
          all?: boolean;
          dryRun?: boolean;
          force?: boolean;
          ssh?: boolean;
          wait?: boolean;
        },
      ) => {
        await fixWpRocketCommand(createClient(), site, opts);
      },
    );

  return program;
}

async function main(): Promise<void> {
  const program = buildProgram();
  await program.parseAsync(process.argv);
}

main().catch(handleError);
