# kinsta-cli

[![npm version](https://img.shields.io/npm/v/kinsta-cli.svg)](https://www.npmjs.com/package/kinsta-cli)
[![npm downloads](https://img.shields.io/npm/dm/kinsta-cli.svg)](https://www.npmjs.com/package/kinsta-cli)
[![node](https://img.shields.io/node/v/kinsta-cli.svg)](https://www.npmjs.com/package/kinsta-cli)
[![license](https://img.shields.io/npm/l/kinsta-cli.svg)](./LICENSE)

> Unofficial CLI for managing [Kinsta](https://kinsta.com)-hosted WordPress sites — bulk health checks, log diagnostics, traffic analytics, cache/PHP control, WP-CLI over the API, and one-shot **wp-rocket PHP 8** remediation.

The binary is installed as `kinsta`.

```bash
npm install -g kinsta-cli
kinsta --help
```

## Configuration

Configuration is read from environment variables:

| Variable            | Description                                      |
| ------------------- | ------------------------------------------------ |
| `KINSTA_API_KEY`    | Personal API key (Bearer token) from MyKinsta    |
| `KINSTA_COMPANY_ID` | Company UUID (used as the `company` query param) |

```bash
export KINSTA_API_KEY=...
export KINSTA_COMPANY_ID=...
```

> Tip: keep these in a secret manager and export them at runtime, e.g. with the 1Password CLI:
> `export KINSTA_API_KEY=$(op read "op://Personal/Kinsta API/KINSTA_API_KEY")`

## Commands

```
kinsta sites                     List all sites (name, domain, status, PHP, live env id)
kinsta health                    Bulk homepage health check (cache-busted) across all sites
kinsta analytics <site>          Traffic & usage analytics (visits, bandwidth, top-N, response codes)
kinsta diagnose <site>           Read the error log and identify the likely cause of a fatal
kinsta cache clear <site>        Clear the site cache (--cdn, --edge for those layers)
kinsta php restart <site>        Restart PHP (clears OPcache)
kinsta php upgrade <domains...>  Preflight PHP 8.2 or 8.3 to 8.4, use --apply to upgrade
kinsta ssh <site>                Open an SSH shell (--info to print details, --exec to run one command)
kinsta wp <site> <command...>    Run a single WP-CLI command via the Kinsta API (no SSH)
kinsta fix wp-rocket [site]      Deactivate the wp-rocket PHP 8 fatal, restart PHP, clear cache
kinsta backup create <site>      Create a manual backup (--tag to label it)
kinsta clone <site> --name <n>   Clone a site's live environment into a new site
kinsta domain list <site>        List a site's domains
kinsta domain add <site> <d...>  Add domain(s) and print the DNS records to set
kinsta domain records <site> <d> Show a domain's verification and pointing records
kinsta domain primary <site> <d> Make a domain primary (search-replaces the old URL)
kinsta dns zones                 List the company's zones on Kinsta DNS
kinsta dns records <zone>        List a zone's records (--type to filter)
kinsta dns add <zone> <t> <n> <v...>  Create a record (--ttl, default 3600)
kinsta dns set <zone> <t> <n> <v...>  Replace an existing record's values / TTL
kinsta dns rm <zone> <t> <n>     Delete a record (asks first; --yes to skip)
kinsta delete site <site>        Permanently delete a site (typed confirmation required)
```

`<site>` accepts a site name, display name, or any domain (exact match wins over substring).

### Examples

```bash
# Find every broken homepage (500s hidden behind a cached 200 are exposed via a cache-buster)
kinsta health --only server_error

# Figure out why a specific site is down
kinsta diagnose example.com

# Fix a single wp-rocket outage (deactivate + PHP restart + cache clear + verify)
kinsta fix wp-rocket example.com

# Scan and fix every affected site at once
kinsta fix wp-rocket --all

# Preview without changing anything
kinsta fix wp-rocket --all --dry-run

# Run a one-off command over SSH
kinsta ssh example.com --exec "wp plugin list --status=active"

# Run a single WP-CLI command via the API (no SSH); --wait polls until it finishes
kinsta wp example.com core version --wait
# quote the command when it has its own flags
kinsta wp example.com "plugin deactivate wp-rocket --skip-plugins --skip-themes"

# Traffic dashboard for one site (default metrics, last 7 days)
kinsta analytics example.com

# Pick specific metrics and a window
kinsta analytics example.com -m visits response-codes top-countries -s 30_days

# Every available metric, custom date range, as JSON
kinsta analytics example.com -m all --from 2025-08-01 --to 2025-08-20 --json

# Fleet-wide one-line summary per site
kinsta analytics --all -m usage response-codes
```

### PHP 8.2 or 8.3 to 8.4

Use exact primary domains. The default target is live. Select staging explicitly with
`--staging` and its own primary domain. Without `--apply` the command only runs read checks.

```bash
kinsta php upgrade --staging stg-example-test.kinsta.cloud
kinsta php upgrade --staging --apply stg-example-test.kinsta.cloud
# Test the site's forms, custom integrations and checkout separately on staging.
kinsta php upgrade example.com
kinsta php upgrade --apply example.com example.org
```

The expected source defaults to PHP 8.2. For PHP 8.3, add `--from 8.3` to
both the preflight and the upgrade. Run each source version in a separate batch.

```bash
kinsta php upgrade --from 8.3 --staging stg-example-test.kinsta.cloud
kinsta php upgrade --from 8.3 --staging --apply stg-example-test.kinsta.cloud
```

The command skips PHP 8.4, rejects other source versions, and requires WordPress 6.7
or newer. It checks the homepage with and without a cache-busting query, the default
login form and recent PHP errors. Even an HTTP 200 response fails the check
if the HTML contains a standard PHP diagnostic with a bold error label,
file name and line number. This includes deprecation messages that may
appear on the regular homepage while the cache-busted page looks healthy.
The cache-busted homepage must return
`BYPASS`, `MISS` or `EXPIRED` in `X-Kinsta-Cache`. If a proxy strips that
header, preflight stops before creating a backup or changing PHP.
Each change waits for a new tagged manual backup to appear in Kinsta, checks
the environment again, changes PHP, clears caches, and verifies the version and
health checks. An explicit automatic-update preference is carried forward.

If a PHP operation reports status 500 while Kinsta still has the environment
locked, the CLI checks that same environment every 10 seconds for up to
15 more minutes. It requires two consecutive unlocked readings at the requested
PHP version before resuming verification. This also applies to a switch back
to the original version. If the environment changes or the result stays
uncertain, the CLI stops and reports the backup tag. Check MyKinsta before
trying again.

If verification fails after the switch, the command attempts to switch PHP back
to the selected source version and recheck the site. It leaves files, orders
and the database in place.
The first failure stops the batch. Check MyKinsta for pending actions before retrying
an interrupted operation or one with an unconfirmed result.

If WordPress runs on a secondary domain attached to the same environment,
keep the Kinsta primary domain as the target. Supply the public WordPress
hostname separately on both runs.

```bash
kinsta php upgrade --wordpress-host archive.example.com example.com
kinsta php upgrade --wordpress-host archive.example.com --apply example.com
```

Use one primary domain per run. The secondary name must be an exact,
unique Kinsta domain record. A wildcard alone is insufficient. The command
checks the WordPress home URL, admin runtime and database schema over SSH
before sending requests to the secondary host. Its uncached REST index must
also identify the same HTTPS home URL at the site root. The command checks
the domain record again after backup and repeats the WordPress checks before
switching PHP, after the switch and on rollback. The PHP change applies to
the whole environment. Domain settings and DNS stay unchanged.

If a single-site installation builds its URLs from `HTTP_HOST`, WP-CLI can
load a different home URL from the one visitors see. To run the admin checks
with the selected environment's primary HTTPS URL, use

```bash
kinsta php upgrade --staging --wp-cli-primary-url stg-example-test.kinsta.cloud
kinsta php upgrade --wp-cli-primary-url example.com
```

The CLI passes `--url` to WP-CLI. It checks the raw `home` and `siteurl`
database options, both runtime URLs and the uncached REST home against the
same HTTPS root. A single trailing slash is optional. Keep the flag with
`--apply` to repeat the checks after backup, switch and rollback. This option
does not change stored URLs. It cannot be combined with `--wordpress-host`.

For a site that intentionally sends visitors from `/` to a fixed HTTPS URL,
verify the redirect rule first. Supply the exact destination on each run,
including the trailing slash if present.

```bash
kinsta php upgrade --expect-home-301 https://other.example.com/welcome/ example.com
```

This option requires HTTP 301 and an exact `Location` match on the plain
homepage. Use a canonical absolute URL without credentials, query or fragment.
The CLI never follows the redirect. The cache-busting request must still
return healthy WordPress HTML on the source domain. The CLI also checks
the admin runtime and database schema over SSH. It repeats these checks
after backup and after each PHP switch, including rollback. Without the
option, a homepage redirect stops preflight.

If Kinsta still lists an older WordPress version after a core update, run
`kinsta php upgrade --verify-wordpress 7.2 example.com` with the exact version
you installed. This checks the WordPress admin runtime over SSH, including the
home domain, database schema and PHP version. WordPress 6.7 or newer is still
required. Keep the flag when adding `--apply`. The command repeats the SSH check
after the backup and verifies the runtime after a PHP switch or rollback.
It does not install WordPress or run a database migration.

For sites using WPS Hide Login, run the staging preflight with
`kinsta php upgrade --staging --wps-hide-login stg-example-test.kinsta.cloud`.
Use the same flag for the upgrade and for live preflight. It requires HTTP 404 at
`/wp-login.php`, an uncached REST index for the exact domain, and a successful
WP-CLI admin bootstrap over SSH with the plugin active and the expected PHP and
WordPress versions. These checks also run after a switch or rollback. The CLI
does not request the private login URL or test signing in. Review other protected
login configurations and redirects individually.

For WooCommerce, include `--woocommerce` in both the preflight and the upgrade.
You can combine it with `--wps-hide-login`.

```bash
kinsta php upgrade --staging --woocommerce stg-shop-test.kinsta.cloud
kinsta php upgrade --woocommerce shop.example.com
```

The check requests one public product from the Store API before the change and
after each PHP switch, including rollback. It requires HTTP 200, a Kinsta cache
bypass and a product list consistent with the total in `X-WP-Total`. An empty
catalog is valid when the total is zero. Test checkout and payment methods
separately on staging. The command never submits an order.

### Analytics metrics

`usage` (this-month plan usage), `visits`, `bandwidth`, `cdn-bandwidth`, `disk-space`,
`response-codes`, `top-countries`, `top-cities`, `top-client-ips`, `top-referrers`,
`top-browsers`, `top-user-agents`, `top-asns`, `top-hosts`, `visits-dispersion` — or `all`.
Windows: `--span 24_hours|7_days|30_days|60_days` (default `7_days`) or `--from`/`--to`.

## Why `fix wp-rocket`?

wp-rocket ≤ 3.16.x calls `substr()` with an integer key in its Cloudflare add-on, which is a
fatal `TypeError` on PHP 8. Because wp-rocket caches HTML, the homepage can return a **cached
200** while every uncached request 500s — so `health` always probes with a cache-busting query
param. wp-rocket is premium (WP-CLI cannot update it), so the safe remediation is to deactivate
it, restart PHP to clear OPcache, and flush the cache. `fix wp-rocket` automates exactly that and
verifies the site recovers.

By default `fix wp-rocket` remediates over the **Kinsta API** (`kinsta wp` under the hood), so no
SSH connection — and therefore no SSH password — is involved. Because the API accepts only a
single `wp` command (no shell chaining or `rm`), it deactivates wp-rocket and sets `WP_CACHE`
false to stop WordPress loading the broken `advanced-cache.php` drop-in. Pass `--wait` to poll each
operation to completion before the homepage is re-checked, or `--ssh` to fall back to the original
SSH + WP-CLI flow (which also removes the drop-in outright).

Verification is deliberately strict: `fix` re-checks the **real** (non cache-busted) homepage the
way a visitor sees it, treats a blank `200` (empty body) as a failure rather than success, retries
a few times to ride out the PHP-FPM restart window (a transient `503`), and re-clears the page
cache once if it finds a stale blank entry. `health` reports the same empty-body case as a distinct
**`BLANK`** status so a fatal swallowed by an output buffer no longer masquerades as healthy.

### `kinsta wp`

Runs one WP-CLI command through the Kinsta API. The API accepts a single `wp ...` invocation with
letters, digits and `_-./:=@'` only — no shell chaining (`&&`, `;`, `|`), quotes, or redirection —
and runs it **asynchronously without returning stdout**. The command prints the operation id;
`--wait` polls until it finishes, `--json` emits machine-readable output. Quote the WP-CLI command
when it carries its own flags (e.g. `kinsta wp <site> "plugin deactivate wp-rocket --skip-plugins"`).
Use `kinsta ssh --exec` when you need the command's output.

### `kinsta delete site`

Deleting a site removes every environment, its database and its files, and Kinsta
offers no undo — so this command is deliberately harder to use than the others.

```bash
kinsta delete site donnadiet --dry-run          # show what would go, change nothing
kinsta delete site donnadiet                    # interactive: retype the site name
kinsta delete site donnadiet --confirm donnadiet  # non-interactive
```

The guardrails, and why each one is there:

- **`<site>` must match exactly.** Every other command accepts a substring; here
  that convenience would let a typo resolve to a site nobody looked at.
- **The confirmation string is the resolved `site.name`**, not the argument you
  typed. Resolving by domain is fine, but you still have to confirm with the name
  printed in the summary — so you have to read it. `--confirm` is therefore
  bound to one specific site and cannot be pasted between invocations.
- **Non-interactive stdin without `--confirm` is refused**, never treated as
  consent, so a stray invocation in CI cannot delete anything.
- **The site is re-read twice**: once so the summary reflects current state
  rather than a cached listing, and again with nothing between that check and
  the irreversible call. Confirming is unbounded — an interactive prompt can sit
  open indefinitely — so a rename landing in that window aborts the delete.
- **There is no `--all` and no wildcard.** One site per invocation.

Deletion is asynchronous: the API answers `202` with an operation id and the site
shows up as `status: deleting` in `kinsta sites` until it finishes. The command
polls that operation, then checks whether the site is actually gone (a `404` on
`GET /sites/{id}`).

That existence check — not the operation status — decides the exit code, because
a delete that failed can still report a finished operation, and one that timed
out may have landed anyway. The site being gone is the only success. If it is
still there, whether polling finished or timed out, the command exits non-zero
so automation cannot carry on as though the site were deleted. `--no-wait`
returns as soon as the request is accepted and makes no such claim.

**Back up first — the command does not.** A verified backup means a database dump
and a `wp-content` archive whose checksums match after transfer, not just files
that exist:

```bash
kinsta ssh <site> --exec "cd <web_root> && wp db export /path/private/db.sql"
kinsta ssh <site> --exec "cd <web_root> && tar czf /path/private/files.tar.gz wp-content wp-config.php"
# download both, then verify: sha256 matches, `tar tzf` lists, and the dump ends
# with "-- Dump completed on ..."
```

### Launching a site from a template

```bash
kinsta backup create template-site --tag pre-clone
kinsta clone template-site --name "Client Name"        # waits, then prints the new site
kinsta domain add clientname client.com www.client.com # prints the DNS records to send
kinsta domain records clientname client.com            # re-print them later
kinsta domain primary clientname client.com            # once DNS is verified
```

`clone` needs an exact source match and refuses a display name already in use, so
re-running it after a slow clone does not start a second copy. `domain add` adds
each domain without a wildcard; Kinsta rejects its `add_with_www_subdomain` flag on
a wildcardless domain, so pass `www.` as its own domain.

### Managing records on Kinsta DNS

```bash
kinsta dns zones
kinsta dns records client.com --type TXT
kinsta dns add client.com CNAME www client.com
kinsta dns add client.com MX @ "10 mx1.mail.example" "20 mx2.mail.example"
kinsta dns set client.com TXT @ "v=spf1 include:_spf.mail.example -all" --ttl 300
kinsta dns rm client.com A staging --yes
```

These commands only reach zones hosted on Kinsta DNS, not a domain whose DNS lives
elsewhere. A record name is `@` for the apex, a label relative to the zone (`www`),
or a fully qualified name; a trailing dot marks a name as absolute. `add` refuses a
record that already exists and `set` refuses one that does not, so neither silently
does the other's job. `set` takes the complete list of values the record should hold:
the API accepts only a diff, so the CLI reads the current values and sends the
added and removed ones.

## SSH host-key verification

Kinsta issues a **password** for SSH/SFTP, so an unverified connection would let a network
man-in-the-middle capture that password (and inject commands during `fix`). kinsta pins each
host key on first use (TOFU): the first connection to a `host:port` records the key's
`SHA256:` fingerprint, and every later connection must match or the connection is refused.

- Pinned keys live in `~/.config/kinsta/known_hosts.json` (override with `KINSTA_KNOWN_HOSTS`,
  or relocate via `XDG_CONFIG_HOME`).
- Keys are pinned per `host:port`, since Kinsta containers share IPs across different ports.
- If a key legitimately changes, delete its entry from the file and reconnect to re-pin.

## Development

```bash
npm install
npm run build       # bundle with rolldown → dist/cli.js
npm run typecheck   # TypeScript 7 (tsc --noEmit)
npm run lint        # oxlint
npm run format      # oxfmt
npm test            # vitest (MSW-backed, VCR-style fixtures)
npm run check       # format:check + lint + typecheck + test
npm run coverage    # V8 reports in coverage/ and PHP upgrade coverage thresholds
```

Tests replay **de-identified** recorded API responses (`test/fixtures/`) through
[MSW](https://mswjs.io/), covering success, rate-limit retry, and error paths. SSH is exercised
through an injectable runner so no real connections are made.

## License

[MIT](./LICENSE)
