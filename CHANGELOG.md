# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.10.1] - 2026-12-24

### Fixed

- `kinsta php upgrade` now keeps checking a locked environment when a PHP
  operation reports status 500. After confirming the requested version twice,
  it runs the usual health checks without repeating the switch.

## [0.10.0] - 2026-12-23

### Added

- `kinsta php upgrade --wp-cli-primary-url` supports single-site WordPress
  installations that derive URLs from `HTTP_HOST`. It verifies stored URLs,
  the WP-CLI admin runtime and the public REST home on the primary HTTPS domain.

## [0.9.0] - 2026-12-23

### Added

- `kinsta php upgrade --wordpress-host <hostname>` verifies a WordPress
  installation on a secondary domain attached to the selected environment.
  The CLI checks the domain binding, WordPress admin runtime and public REST
  index before changing PHP.

## [0.8.0] - 2026-12-23

### Added

- `kinsta php upgrade --expect-home-301 <url>` checks a configured homepage
  redirect without following it. The uncached homepage and WordPress admin
  runtime must pass verification on the original site.

### Fixed

- Operation polling retries HTTP 502, 503 and 504 within the original poll
  window. It keeps the same operation ID and never resends the change.

## [0.7.0] - 2026-12-23

### Added

- `kinsta php upgrade --from 8.3` upgrades PHP 8.3 sites to 8.4 and restores
  8.3 if verification fails. The default source remains 8.2.

## [0.6.1] - 2026-12-23

### Fixed

- `kinsta php upgrade` detects PHP diagnostics printed in the HTML of either
  homepage probe or the login form. Persistent diagnostics stop preflight
  or trigger rollback after a PHP switch.

## [0.6.0] - 2026-12-23

### Added

- `kinsta php upgrade --verify-wordpress <version>` checks the installed version
  and database schema over SSH when Kinsta still reports a previous release.
- `kinsta php upgrade --woocommerce` checks the public Store API product list
  before changing PHP and after each switch or rollback, including empty stores.
- `kinsta php upgrade --wps-hide-login` verifies a hidden default login with
  the REST index and an admin runtime check over SSH.

### Fixed

- `kinsta php upgrade` now requires an explicit origin cache status on the
  cache-busted homepage during preflight, verification and rollback.
- PHP health checks no longer wait for a cloned response stream when discarding an HTTP error.

## [0.5.0] - 2026-12-22

### Added

- `kinsta php upgrade <domains...>` checks exact live primary domains for
  a PHP 8.2 to 8.4 migration. Use `--staging` for staging domains and
  `--apply` to create a verified manual backup and perform the upgrade.
- The upgrade checks ordinary and uncached pages, the login form, recent
  PHP errors and the resulting engine version. Failed verification stops
  the batch and attempts a PHP rollback without restoring the database.
- `npm run coverage` measures source coverage and enforces minimum coverage
  for the upgrade command. CI also installs the packaged CLI with strict
  Node engine checks.

### Fixed

- Retry interrupted API reads without replaying writes on network failures.
  Missing log data now raises an error during health verification.
- Restore strict installation on Node 20 using the compatible Commander 14
  release line.

## [0.4.0] - 2026-11-09

### Added

- `kinsta delete site <site>` — permanently delete a site. The name must
  match exactly, the confirmation is the resolved site name (typed, or
  `--confirm <name>`), stdin without a TTY is refused, and `--dry-run` shows
  what would go. Success is reported only once the site is gone.
- `kinsta backup create <site>` — manual backup of the live environment.
- `kinsta clone <site> --name <display-name>` — clone a site into a new one,
  wait for it, and print the new site's name, env id and temporary domain.
- `kinsta domain list|add|records|primary` — add domains, print the DNS
  verification and pointing records, and switch the primary domain.
- `kinsta dns zones|records|add|set|rm` — manage records of zones hosted on
  Kinsta DNS. Names accept `@`, a label relative to the zone, or a fully
  qualified name; TXT values are quoted for you. `set` replaces a record's
  values by sending the API the diff; `rm` asks before deleting unless given
  `--yes`.

### Fixed

- `kinsta --version` reported 0.2.0; it now reads the version from
  `package.json` at build time.
- Waiting on an operation no longer gives up on a dropped connection; the
  poll retries as it does for an operation that is not visible yet.
- A failed operation now reports Kinsta's actual reason (e.g. a domain
  already in use) instead of the generic "Operation failed!".

## [0.3.0] - 2026-08-21

### Added

- `kinsta wp <site> <command...>` — run a single WP-CLI command through the
  Kinsta API without SSH. Supports `--wait` (poll the operation to completion)
  and `--json`. The API runs commands asynchronously and returns no stdout.
- `health` now flags a new `blank` category: a `200` response with an empty
  body (e.g. a plugin fatal swallowed by an early output buffer), which
  previously looked healthy. `checkHealth` reads a small body prefix to detect
  this without downloading the whole page.

### Changed

- `fix wp-rocket` now remediates over the Kinsta API by default (no SSH
  password exchange, closing the man-in-the-middle exposure). It deactivates
  wp-rocket and sets `WP_CACHE` false to stop the broken `advanced-cache.php`
  drop-in from loading. Added `--wait` to await each operation before
  verifying, and `--ssh` to fall back to the original SSH + WP-CLI flow.
- `fix wp-rocket` verification is hardened: it now probes the real (non
  cache-busted) homepage the way a visitor sees it, treats a blank `200` as a
  failure, retries a few times to ride out the PHP-FPM restart window
  (transient `503`), and re-clears the page cache once when it sees a stale
  blank cache entry.

### Fixed

- `getSshConfig` now handles the flat `GET .../ssh/config` response shape the
  Kinsta API actually returns (previously it assumed an `environment` wrapper,
  causing `Cannot read properties of undefined (reading 'host')` for
  `ssh --info/--exec` and the `--ssh` fix path). The legacy wrapped shape is
  still supported.

## [0.2.0] - 2026-08-20

### Added

- `kinsta analytics <site>` command exposing every Kinsta analytics endpoint:
  - Time series: `visits`, `bandwidth`, `cdn-bandwidth`, `disk-space`.
  - `usage` — this-month plan usage (visits plus server and CDN bandwidth).
  - `response-codes` — HTTP status-code breakdown.
  - Top-N: `top-countries`, `top-cities`, `top-client-ips`, `top-referrers`,
    `top-browsers`, `top-user-agents`, `top-asns`, `top-hosts`.
  - `visits-dispersion` — device split over time.
- Metric selection with `-m/--metric <name...>` (or `all`), time windows via
  `-s/--span 24_hours|7_days|30_days|60_days` (default `7_days`) or
  `--from`/`--to`, `-n/--top` for top-N rows, `--json`, and `--all` for a
  fleet-wide per-site summary.

## [0.1.1] - 2026-08-20

### Security

- SSH connections now verify host keys with trust-on-first-use (TOFU) pinning.
  Previously `ssh2` accepted any host key, so a network man-in-the-middle could
  capture the API-issued SSH password and inject commands during `fix`. Keys are
  pinned per `host:port` and a changed key now refuses the connection.

### Added

- Pinned host keys persist to `~/.config/kinsta/known_hosts.json` (overridable
  via `KINSTA_KNOWN_HOSTS` or `XDG_CONFIG_HOME`).

## [0.1.0] - 2026-08-20

### Added

- Initial CLI for managing Kinsta-hosted WordPress sites, with commands:
  `sites`, `health`, `diagnose`, `cache clear`, `php restart`, `ssh`, and
  `fix wp-rocket`.
- Homepage health checks are cache-busted so a cached 200 never hides a 500.
- `fix wp-rocket` remediates the wp-rocket PHP 8 fatal (deactivate over SSH,
  restart PHP, clear cache, verify), with `--all`, `--dry-run`, and `--force`.
- Rate-limit aware API client (serialized requests plus exponential backoff).
- MSW-backed, VCR-style test suite using de-identified fixtures.

## [0.0.1] - 2026-08-20

### Added

- Placeholder package to reserve the `kinsta-cli` name on npm.

[Unreleased]: https://github.com/linyiru/kinsta-cli/compare/v0.10.1...HEAD
[0.10.1]: https://github.com/linyiru/kinsta-cli/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/linyiru/kinsta-cli/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/linyiru/kinsta-cli/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/linyiru/kinsta-cli/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/linyiru/kinsta-cli/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/linyiru/kinsta-cli/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/linyiru/kinsta-cli/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/linyiru/kinsta-cli/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/linyiru/kinsta-cli/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/linyiru/kinsta-cli/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/linyiru/kinsta-cli/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/linyiru/kinsta-cli/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/linyiru/kinsta-cli/releases/tag/v0.1.0
[0.0.1]: https://github.com/linyiru/kinsta-cli/releases/tag/v0.0.1
