import { beforeEach, describe, expect, it, vi } from "vitest";
import { KinstaClient } from "../src/api.ts";
import { phpUpgradeCommand } from "../src/commands/php-upgrade.ts";
import { Ssh2Runner } from "../src/ssh.ts";
import type { Environment, Site } from "../src/types.ts";

const live = "example.test";
const stage = "test.example.test";

const ok = (v: unknown) => Response.json(v);

function rig() {
  const writes: string[] = [];
  const versions: string[] = [];
  const env: Environment = {
    name: "live",
    display_name: "Live",
    id: "live-id",
    wordpress_version: "7.1.5",
    primaryDomain: { id: "primary", name: live, type: "live" },
    container_info: { id: "box", php_engine_version: "php8.2" },
    is_opt_out_from_automatic_php_update: true,
  };
  const staging: Environment = {
    ...structuredClone(env),
    id: "test-id",
    name: "staging",
    primaryDomain: { id: "stg", name: stage, type: "staging" },
  };
  const site: Site = {
    id: "site",
    name: "example",
    display_name: "Example",
    status: "live",
    environments: [env, staging],
  };
  const flags = {
    backup: true,
    badPage: false,
    fatal: false,
    busy: false,
    timeout: false,
    failRollback: false,
    unavailablePoll: false,
    cacheBypass: false,
    cacheEnabledAfter: false,
  };
  let tag = "";
  let latest = env;
  const api: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.slice(3);
    const payload = JSON.parse(String(init?.body ?? "{}"));
    if (path === "/sites") return ok({ company: { sites: [site] } });
    if (path === "/sites/site/environments") return ok({ site });
    if (path === "/operations/change" && flags.unavailablePoll) {
      flags.unavailablePoll = false;
      return new Response(null, { status: 503 });
    }
    if (path.startsWith("/operations/"))
      return ok({ status: flags.timeout ? 202 : 200, message: "OK" });
    if (path.endsWith("/logs")) {
      const logs =
        "PHP Fatal error: old\n" +
        (flags.fatal && versions.includes("8.4") ? "PHP Fatal error: new" : "");
      return ok({ environment: { container_info: { logs } } });
    }
    if (path.endsWith("/backups")) {
      return ok({
        environment: {
          backups: flags.backup && tag ? [{ type: "manual", id: "new", note: tag }] : [],
        },
      });
    }
    writes.push(path);
    if (path.endsWith("/manual-backups")) {
      tag = payload.tag;
      if (flags.busy) env.is_blocked = true;
      return ok({ operation_id: "backup" });
    }
    if (path === "/sites/tools/modify-php-version") {
      expect(init?.method).toBe("PUT");
      latest = site.environments.find((x) => x.id === payload.environment_id)!;
      expect(payload.is_opt_out_from_automatic_php_update).toEqual(
        latest.is_opt_out_from_automatic_php_update ?? undefined,
      );
      versions.push(payload.php_version);
      if (flags.failRollback && payload.php_version === "8.2")
        return Response.json({ message: "rejected" }, { status: 400 });
      latest.container_info!.php_engine_version = "php" + payload.php_version;
      return ok({ operation_id: "change" });
    }
    if (path.endsWith("/clear-all-cache") || path.endsWith("/clear-cache"))
      return ok({ operation_id: "clear" });
    throw Error("Unexpected API request " + path);
  };
  const client = new KinstaClient({
    apiKey: "fixture",
    companyId: "test",
    fetch: api,
    sleep: async () => {},
  });
  const probe = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
    if (
      flags.badPage &&
      latest.container_info?.php_engine_version === "php8.4" &&
      String(input).includes("kinstahealth")
    )
      return new Response("   ");
    const cached =
      flags.cacheEnabledAfter && latest.container_info?.php_engine_version === "php8.4";
    return new Response('<title>site</title><body><input name="log"></body>', {
      headers: { "x-kinsta-cache": flags.cacheBypass && !cached ? "BYPASS" : "MISS" },
    });
  });
  const run = (domains = [live], isStage = false, apply = true) =>
    phpUpgradeCommand(client, domains, {
      fetch: probe,
      staging: isStage,
      apply,
      pause: async () => {},
    });
  return { run, flags, writes, versions, env, staging, probe, site, client };
}

function hiddenRig() {
  const r = rig();
  r.env.web_root = "/www/example_123/public/";
  const config = vi.spyOn(r.client, "getSshConfig").mockResolvedValue({
    host: "ssh.example.test",
    name: "test",
    user: "wp",
    port: "22",
    ssh_command: "",
  });
  vi.spyOn(r.client, "getSshPassword").mockResolvedValue("fixture");
  const admin = vi.fn(async () => ({
    code: 0,
    stdout:
      "WPS_OK example.test 7.1.5 " + r.env.container_info!.php_engine_version!.slice(3) + "\n",
    stderr: "",
  }));
  const site = r.probe.getMockImplementation()!;
  const controls = {
    status: 404,
    cache: "BYPASS",
    home: "https://example.test",
    namespaces: ["wp/v2"],
  };
  r.probe.mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/wp-login.php") return new Response("", { status: controls.status });
    if (url.searchParams.has("rest_route")) {
      expect(url.searchParams.get("rest_route")).toBe("/");
      expect(url.searchParams.get("kinstahealth")).toBeTruthy();
      return Response.json(
        { home: controls.home, namespaces: controls.namespaces },
        { headers: { "x-kinsta-cache": controls.cache } },
      );
    }
    return site(input);
  });
  const runHidden = (apply = true) =>
    phpUpgradeCommand(r.client, [live], {
      apply,
      wpsHideLogin: true,
      runner: { run: admin, shell: vi.fn() },
      fetch: r.probe,
      pause: async () => {},
    });
  return { ...r, runHidden, controls, admin, config };
}

const alias = "archive.example.test";

function primaryRig() {
  const r = hiddenRig();
  const admin = vi.fn(async (_config: unknown, _cmd: string) => ({
    code: 0,
    stdout:
      "WPS_OK https://" + live + " 7.1.5 " + r.env.container_info!.php_engine_version!.slice(3),
    stderr: "",
  }));
  const runPrimary = (apply = true) =>
    phpUpgradeCommand(r.client, [live], {
      apply,
      wpCliPrimaryUrl: true,
      wpsHideLogin: true,
      runner: { run: admin, shell: vi.fn() },
      fetch: r.probe,
      pause: async () => {},
    });
  return { ...r, admin, runPrimary };
}

describe("WP-CLI with the primary HTTPS URL", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  it.each([
    "example.test/path",
    "foo bar.test",
    "example.test:8443",
    "https://example.test",
    "example.test\n",
  ])("validates all primary hostnames before preflight (%s)", async (invalid) => {
    const r = rig();
    const list = vi.spyOn(r.client, "listSites");
    await expect(
      phpUpgradeCommand(r.client, [live, invalid], { wpCliPrimaryUrl: true }),
    ).rejects.toThrow(/--wp-cli-primary-url/);
    expect(list).not.toHaveBeenCalled();
  });
  it("checks both raw options and the effective URLs for a single site", async () => {
    const r = primaryRig();
    await r.runPrimary(false);
    const cmd = r.admin.mock.calls[0]![1];
    expect(cmd).toContain("wp --url=https://example.test --context=admin eval");
    expect(cmd).toContain("is_multisite()");
    expect(cmd).toContain('["home","siteurl"]');
    expect(cmd).toContain("SELECT option_value");
    expect(cmd).toContain('[$base,$base."/"],true)');
    expect(cmd).toContain("untrailingslashit(site_url())");
    expect(cmd).toContain("untrailingslashit(home_url())");
    expect(cmd).toContain("wps-hide-login/wps-hide-login.php");
    expect(r.probe).toHaveBeenCalledTimes(4);
    expect(r.writes).toEqual([]);
  });
  it("preserves the default WP-CLI context without the flag", async () => {
    const r = hiddenRig();
    await r.runHidden(false);
    expect(r.admin).toHaveBeenCalledWith(expect.anything(), expect.not.stringContaining("--url="));
  });
  it("uses the staging hostname and uncached REST index even with a public login", async () => {
    const r = hiddenRig();
    r.staging.web_root = "/www/test/public";
    r.controls.home = "https://" + stage + "/";
    r.admin.mockResolvedValue({
      code: 0,
      stdout: "WP_OK https://" + stage + " 7.1.5 8.2",
      stderr: "",
    });
    const fetch = vi.fn(async (input: Parameters<typeof globalThis.fetch>[0]) => {
      const url = new URL(String(input));
      expect(url.hostname).toBe(stage);
      if (url.pathname === "/wp-login.php")
        return new Response('<title>Login</title><body><input name="log"></body>');
      return r.probe(input);
    });
    await phpUpgradeCommand(r.client, [stage], {
      staging: true,
      wpCliPrimaryUrl: true,
      runner: { run: r.admin, shell: vi.fn() },
      fetch,
    });
    expect(r.admin).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("wp --url=https://" + stage + " "),
    );
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(r.writes).toEqual([]);
  });
  it("stops if the stored URL check emits no marker after backup", async () => {
    const r = primaryRig();
    r.admin
      .mockImplementationOnce(r.admin.getMockImplementation()!)
      .mockResolvedValueOnce({ code: 0, stdout: "", stderr: "" });
    await expect(r.runPrimary()).rejects.toThrow(/verify the WordPress admin/);
    expect(r.versions).toEqual([]);
    expect(r.writes).toEqual(["/sites/environments/live-id/manual-backups"]);
  });
  it.each(["http://" + live, "https://" + live + "/blog", "https://" + alias])(
    "rejects a different REST home %s",
    async (home) => {
      const r = primaryRig();
      r.controls.home = home;
      await expect(r.runPrimary()).rejects.toThrow(/REST index/);
      expect(r.writes).toEqual([]);
    },
  );
  it("verifies the primary URL on switch and rollback", async () => {
    const r = primaryRig();
    r.flags.badPage = true;
    await expect(r.runPrimary()).rejects.toThrow(/Rollback verified/);
    expect(r.versions).toEqual(["8.4", "8.2"]);
    expect(r.admin).toHaveBeenCalledTimes(6);
    expect(r.admin.mock.calls.every(([, cmd]) => cmd.includes("--url=https://" + live))).toBe(true);
  });
});

function aliasRig() {
  const r = hiddenRig();
  r.env.domains = [{ name: alias, type: "live", id: "alias-id" }];
  r.controls.status = 200;
  r.controls.home = "https://" + alias;
  r.admin.mockImplementation(async () => ({
    code: 0,
    stdout:
      "WP_OK https://" +
      alias +
      " 7.1.5 " +
      r.env.container_info!.php_engine_version!.slice(3) +
      "\n",
    stderr: "",
  }));
  const fetch = vi.fn(async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.hostname).toBe(alias);
    expect(init?.redirect).toBe("manual");
    if (url.pathname === "/wp-login.php" && r.controls.status === 200)
      return new Response('<title>Login</title><body><input name="log"></body>');
    return r.probe(input);
  });
  const runAlias = (apply = true, wordpressHost = alias) =>
    phpUpgradeCommand(r.client, [live], {
      wordpressHost,
      apply,
      fetch,
      runner: { run: r.admin, shell: vi.fn() },
      pause: async () => {},
    });
  return { ...r, fetch, runAlias };
}

describe("WordPress on a secondary domain", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  it.each([
    "",
    "localhost",
    "https://example.test",
    "example.test:443",
    "example.test/",
    "*.example.test",
    "127.0.0.1",
    "bad host.test",
    "x".repeat(64) + ".test",
    "a.test?b",
    "foo@host.test",
  ])("rejects invalid hosts before looking up sites %s", async (wordpressHost) => {
    const r = rig();
    const list = vi.spyOn(r.client, "listSites");
    await expect(phpUpgradeCommand(r.client, [live], { wordpressHost })).rejects.toThrow(
      /--wordpress-host/,
    );
    expect(list).not.toHaveBeenCalled();
  });
  it("does not reuse one alias across a batch or allow a self redirect", async () => {
    const r = rig();
    const list = vi.spyOn(r.client, "listSites");
    await expect(
      phpUpgradeCommand(r.client, [live, stage], { wordpressHost: alias }),
    ).rejects.toThrow(/exactly one/);
    await expect(
      phpUpgradeCommand(r.client, [live], {
        wordpressHost: alias,
        expectHome301: "https://" + alias + "/",
      }),
    ).rejects.toThrow(/--expect-home-301/);
    expect(list).not.toHaveBeenCalled();
  });
  it.each(["missing", "wrong environment", "duplicate", "primary", "ambiguous", "no ID"])(
    "won't probe an unconfirmed alias (%s)",
    async (reason) => {
      const r = aliasRig();
      if (reason === "missing") delete r.env.domains;
      if (reason === "wrong environment") {
        r.staging.domains = r.env.domains;
        delete r.env.domains;
      }
      if (reason === "duplicate") r.env.domains!.push(r.env.domains![0]!);
      if (reason === "ambiguous") r.staging.domains = r.env.domains;
      if (reason === "no ID") r.env.domains![0]!.id = "";
      await expect(r.runAlias(true, reason === "primary" ? live : alias)).rejects.toThrow(
        /exact secondary/,
      );
      expect(r.admin).not.toHaveBeenCalled();
      expect(r.fetch).not.toHaveBeenCalled();
      expect(r.writes).toEqual([]);
    },
  );
  it("checks WordPress before making any requests to the alias", async () => {
    const r = aliasRig();
    r.admin.mockResolvedValueOnce({
      code: 0,
      stdout: "WP_OK https://example.test 7.1.5 8.2",
      stderr: "",
    });
    await expect(r.runAlias()).rejects.toThrow(/verify the WordPress admin/);
    expect(r.fetch).not.toHaveBeenCalled();
    expect(r.writes).toEqual([]);
  });
  it.each(["http://" + alias, "https://" + alias + "/blog", "https://example.test/"])(
    "rejects a mismatched REST home %s",
    async (home) => {
      const r = aliasRig();
      r.controls.home = home;
      await expect(r.runAlias()).rejects.toThrow(/REST index/);
      expect(r.writes).toEqual([]);
    },
  );
  it("requires the uncached REST index and a real login page", async () => {
    const r = aliasRig();
    r.controls.cache = "HIT";
    await expect(r.runAlias()).rejects.toThrow(/REST index/);
    r.controls.status = 404;
    await expect(r.runAlias()).rejects.toThrow(/HTTP 404/);
    expect(r.writes).toEqual([]);
  });
  it("preflights the exact alias without writing", async () => {
    const r = aliasRig();
    await r.runAlias(false, alias.toUpperCase());
    expect(r.admin).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("untrailingslashit(home_url())"),
    );
    expect(r.fetch).toHaveBeenCalledTimes(4);
    expect(r.writes).toEqual([]);
  });
  it("rechecks the same domain record after backup", async () => {
    const r = aliasRig();
    vi.spyOn(r.client, "listEnvironments").mockImplementation(async () => [
      { ...r.env, domains: [{ name: alias, id: "replacement", type: "live" }] },
    ]);
    await expect(r.runAlias()).rejects.toThrow(/Environment changed/);
    expect(r.versions).toEqual([]);
    expect(r.writes).toEqual(["/sites/environments/live-id/manual-backups"]);
  });
  it("stops before switching if WordPress moves during backup", async () => {
    const r = aliasRig();
    const initial = r.admin.getMockImplementation()!;
    r.admin
      .mockImplementationOnce(initial)
      .mockResolvedValueOnce({ code: 0, stdout: "WP_OK https://other.test 7.1.5 8.2", stderr: "" });
    await expect(r.runAlias()).rejects.toThrow(/verify the WordPress admin/);
    expect(r.fetch).toHaveBeenCalledTimes(4);
    expect(r.versions).toEqual([]);
  });
  it("also checks the public alias after backup and after the switch", async () => {
    const r = aliasRig();
    await r.runAlias();
    expect(r.admin).toHaveBeenCalledTimes(3);
    expect(r.fetch).toHaveBeenCalledTimes(12);
    expect(r.versions).toEqual(["8.4"]);
    expect(r.writes).toContain("/sites/environments/live-id/clear-all-cache");
  });
  it("checks the alias again after a rollback", async () => {
    const r = aliasRig();
    r.flags.badPage = true;
    await expect(r.runAlias()).rejects.toThrow(/Rollback verified/);
    expect(r.versions).toEqual(["8.4", "8.2"]);
    expect(r.admin).toHaveBeenCalledTimes(6);
    expect(String(r.fetch.mock.calls.at(-1)?.[0])).toContain("https://" + alias + "/?rest_route=");
  });
});

const destination = "https://other.test/new/";

function redirectRig() {
  const r = hiddenRig();
  const home = vi.fn(() => Response.redirect(destination, 301));
  const fetch: typeof globalThis.fetch = async (input, init) => {
    expect(init?.redirect).toBe("manual");
    const url = new URL(String(input));
    expect(url.origin).toBe("https://" + live);
    return url.pathname === "/" && !url.search ? home() : r.probe(input);
  };
  const runRedirect = () =>
    phpUpgradeCommand(r.client, [live], {
      apply: true,
      expectHome301: destination,
      wpsHideLogin: true,
      runner: { run: r.admin, shell: vi.fn() },
      fetch,
      pause: async () => {},
    });
  return { ...r, home, runRedirect };
}

function catalog(products: unknown, total: string, cache = "BYPASS") {
  return Response.json(products, { headers: { "x-wp-total": total, "x-kinsta-cache": cache } });
}

function storeProbe(fallback: typeof fetch, products: () => Response): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    if (url.searchParams.get("rest_route") !== "/wc/store/v1/products")
      return fallback(input, init);
    expect(url.origin).toBe("https://" + live);
    expect(url.pathname).toBe("/");
    expect(url.searchParams.get("per_page")).toBe("1");
    expect(url.searchParams.get("kinstahealth")).toBeTruthy();
    expect(init?.redirect).toBe("manual");
    expect(init?.method ?? "GET").toBe("GET");
    return products();
  };
}

describe("PHP operation reports failure while Kinsta is still switching", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  function delayed(status = 500, busy = true) {
    const r = rig();
    const poll = r.client.getOperation.bind(r.client);
    vi.spyOn(r.client, "getOperation").mockImplementation(async (id) => {
      if (id !== "change") return poll(id);
      r.env.is_blocked = busy;
      return { status, message: "job failed" };
    });
    const wait = vi.fn((_attempt: number) => {
      r.env.is_blocked = false;
    });
    const run = (from: "8.2" | "8.3" = "8.2") =>
      phpUpgradeCommand(r.client, [live], {
        from,
        apply: true,
        fetch: r.probe,
        pause: async (ms) => {
          if (ms === 10_000) wait(wait.mock.calls.length + 1);
        },
      });
    return { ...r, wait, run };
  }

  it("requires two consecutive unlocked reads before clearing caches and verifying the site", async () => {
    const r = delayed();
    r.wait.mockImplementation((attempt) => {
      expect(r.writes).toHaveLength(2);
      expect(r.probe).toHaveBeenCalledTimes(3);
      r.env.is_blocked = attempt === 1 || attempt === 3;
      r.env.container_info!.php_engine_version = attempt === 1 ? "php8.2" : "php8.4";
    });
    await r.run();
    expect(r.wait).toHaveBeenCalledTimes(5);
    expect(r.versions).toEqual(["8.4"]);
    expect(r.writes.at(-1)).toContain("clear-all-cache");
    expect(r.probe).toHaveBeenCalledTimes(6);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("500"));
  });

  it("still rolls back a failed health check and checks a delayed rollback to 8.3", async () => {
    const r = delayed();
    r.env.container_info!.php_engine_version = "php8.3";
    r.flags.badPage = true;
    await expect(r.run("8.3")).rejects.toThrow(/unhealthy.*Rollback verified/);
    expect(r.versions).toEqual(["8.4", "8.3"]);
    expect(r.wait).toHaveBeenCalledTimes(4);
  });

  it("stops after fifteen minutes without another write when the lock persists", async () => {
    const r = delayed();
    r.wait.mockImplementation(() => {});
    await expect(r.run()).rejects.toThrow(/failed \(500\).*Recovery unconfirmed.*Backup php84-/);
    expect(r.wait).toHaveBeenCalledTimes(90);
    expect(r.writes).toHaveLength(2);
  });

  it.each(["identity", "preference", "version", "read"] as const)(
    "stops without another write if the second observation fails on %s",
    async (reason) => {
      const r = delayed();
      r.wait.mockImplementation((attempt) => {
        r.env.is_blocked = false;
        if (attempt < 2) return;
        if (reason === "identity") r.env.primaryDomain!.name = "changed.test";
        if (reason === "preference") r.env.is_opt_out_from_automatic_php_update = false;
        if (reason === "version") r.env.container_info!.php_engine_version = "php8.5";
        if (reason === "read")
          vi.spyOn(r.client, "listEnvironments").mockRejectedValueOnce(new Error("offline"));
      });
      await expect(r.run()).rejects.toThrow(/failed \(500\).*Recovery unconfirmed.*Backup php84-/);
      expect(r.writes).toHaveLength(2);
      expect(r.wait).toHaveBeenCalledTimes(2);
    },
  );

  it("leaves other operation failures on the usual recovery path", async () => {
    const r = delayed(400);
    await expect(r.run()).rejects.toThrow(/failed \(400\).*still busy/);
    expect(r.wait).not.toHaveBeenCalled();
    expect(r.versions).toEqual(["8.4"]);
  });

  it("does not reinterpret an unlocked 500 as a successful operation", async () => {
    const r = delayed(500, false);
    await expect(r.run()).rejects.toThrow(/failed \(500\)/);
    expect(r.wait).not.toHaveBeenCalled();
    expect(r.versions).toEqual(["8.4", "8.2"]);
  });
});

describe("php upgrade", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  it("preflights without writing by default", async () => {
    const r = rig();
    await r.run([live], false, false);
    expect(r.writes).toEqual([]);
    expect(r.probe).toHaveBeenCalledTimes(3);
  });
  it.each([
    "",
    "/new",
    "http://other.test/",
    "https://user@other.test/",
    "https://bad host/",
    "https://other.test/../",
    "https://other.test/?a",
    "https://other.test/#x",
    "https://example.test/",
  ])(
    "rejects an invalid or looping homepage destination %s before any request",
    async (expectHome301) => {
      const r = rig();
      const list = vi.spyOn(r.client, "listSites");
      await expect(phpUpgradeCommand(r.client, [live], { expectHome301 })).rejects.toThrow(
        /--expect-home-301/,
      );
      expect(list).not.toHaveBeenCalled();
    },
  );
  it("rejects a homepage 301 by default", async () => {
    const r = rig();
    r.probe.mockResolvedValueOnce(Response.redirect(destination, 301));
    await expect(r.run()).rejects.toThrow(/HTTP 301/);
    expect(r.writes).toEqual([]);
  });
  it("avoids a second switch or rollback after a temporary PHP status outage", async () => {
    const r = rig();
    r.flags.unavailablePoll = true;
    await r.run();
    expect(r.flags.unavailablePoll).toBe(false);
    expect(r.versions).toEqual(["8.4"]);
    expect(r.writes).toEqual([
      "/sites/environments/live-id/manual-backups",
      "/sites/tools/modify-php-version",
      "/sites/environments/live-id/clear-all-cache",
    ]);
  });
  it("requires an admin check for a configured 301 even with a public login", async () => {
    const r = rig();
    r.probe.mockResolvedValueOnce(Response.redirect(destination, 301));
    await expect(
      phpUpgradeCommand(r.client, [live], {
        fetch: r.probe,
        apply: true,
        expectHome301: destination,
      }),
    ).rejects.toThrow(/WordPress root/);
    expect(r.probe).toHaveBeenCalledTimes(3);
    expect(r.writes).toEqual([]);
  });
  it("rejects a redirect on the uncached probe even when its target matches", async () => {
    const r = redirectRig();
    r.probe.mockResolvedValueOnce(Response.redirect(destination, 301));
    await expect(r.runRedirect()).rejects.toThrow(/kinstahealth=.*HTTP 301/);
    expect(r.writes).toEqual([]);
  });
  it("checks a configured homepage 301 at each step without visiting the destination", async () => {
    const r = redirectRig();
    await r.runRedirect();
    expect(r.home).toHaveBeenCalledTimes(3);
    expect(r.admin).toHaveBeenCalledTimes(3);
    expect(r.versions).toEqual(["8.4"]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("homepage 301"));
  });
  it.each([200, 302, 308, 301])(
    "blocks mismatched or missing Location on HTTP %i",
    async (status) => {
      const r = redirectRig();
      r.home.mockResolvedValueOnce(
        new Response(null, { status, headers: status === 301 ? {} : { Location: destination } }),
      );
      await expect(r.runRedirect()).rejects.toThrow(/Expected HTTP 301/);
      expect(r.writes).toEqual([]);
    },
  );
  it("rechecks the exact 301 path after backup before switching", async () => {
    const r = redirectRig();
    r.home
      .mockResolvedValueOnce(Response.redirect(destination, 301))
      .mockResolvedValueOnce(Response.redirect(destination + "more", 301));
    await expect(r.runRedirect()).rejects.toThrow(/Expected HTTP 301/);
    expect(r.versions).toEqual([]);
    expect(r.writes).toHaveLength(1);
  });
  it("restores PHP if the redirect changes on the new version", async () => {
    const r = redirectRig();
    r.home.mockImplementation(() =>
      Response.redirect(r.versions.at(-1) === "8.4" ? "https://other.test/new" : destination, 301),
    );
    await expect(r.runRedirect()).rejects.toThrow(/Expected HTTP 301.*Rollback verified/);
    expect(r.versions).toEqual(["8.4", "8.2"]);
  });
  it("still rolls back if the uncached homepage fails behind an expected 301", async () => {
    const r = redirectRig();
    r.flags.badPage = true;
    await expect(r.runRedirect()).rejects.toThrow(/unhealthy.*Rollback verified/);
    expect(r.versions).toEqual(["8.4", "8.2"]);
  });
  it("requires an explicit 8.3 source and rejects a mixed batch before any backup", async () => {
    const r = rig();
    r.env.container_info!.php_engine_version = "php8.3";
    await expect(r.run()).rejects.toThrow(/expected PHP 8.2, found php8.3/);
    const second = structuredClone(r.env);
    second.id = "other";
    second.primaryDomain!.name = "other.test";
    second.container_info!.php_engine_version = "php8.2";
    r.site.environments.push(second);
    await expect(
      phpUpgradeCommand(r.client, [live, "other.test"], { from: "8.3", apply: true }),
    ).rejects.toThrow(/expected PHP 8.3, found php8.2/);
    expect(r.writes).toEqual([]);
  });
  it.each(["8.1", "8.4", "8.3.0", "php8.3", ""])("rejects unsupported source %j", async (from) => {
    const r = rig();
    const list = vi.spyOn(r.client, "listSites");
    await expect(phpUpgradeCommand(r.client, [live], { from, apply: true })).rejects.toThrow(
      /--from/,
    );
    expect(list).not.toHaveBeenCalled();
    expect(r.writes).toEqual([]);
  });
  it("upgrades a staging site from 8.3 and leaves its live site untouched", async () => {
    const r = rig();
    r.staging.container_info!.php_engine_version = "php8.3";
    await phpUpgradeCommand(r.client, [stage], {
      from: "8.3",
      staging: true,
      apply: true,
      fetch: r.probe,
      pause: async () => {},
    });
    expect(r.writes[0]).toBe("/sites/environments/test-id/manual-backups");
    expect(r.versions).toEqual(["8.4"]);
    expect(r.env.container_info!.php_engine_version).toBe("php8.2");
  });
  it("stops if 8.3 changes to 8.2 during backup", async () => {
    const r = rig();
    r.env.container_info!.php_engine_version = "php8.3";
    const changed = structuredClone(r.env);
    changed.container_info!.php_engine_version = "php8.2";
    vi.spyOn(r.client, "listEnvironments").mockResolvedValue([changed]);
    await expect(
      phpUpgradeCommand(r.client, [live], {
        from: "8.3",
        apply: true,
        fetch: r.probe,
        pause: async () => {},
      }),
    ).rejects.toThrow(/changed during backup/);
    expect(r.versions).toEqual([]);
  });
  it("checks 8.3 over SSH before and after backup and verifies rollback to 8.3", async () => {
    const r = hiddenRig();
    r.env.container_info!.php_engine_version = "php8.3";
    r.flags.fatal = true;
    await expect(
      phpUpgradeCommand(r.client, [live], {
        from: "8.3",
        apply: true,
        wpsHideLogin: true,
        verifyWordpress: "7.1.5",
        runner: { run: r.admin, shell: vi.fn() },
        fetch: r.probe,
        pause: async () => {},
      }),
    ).rejects.toThrow(/New fatal error.*Rollback verified/);
    expect(r.versions).toEqual(["8.4", "8.3"]);
    expect(r.admin).toHaveBeenCalledTimes(4);
    expect(r.env.container_info!.php_engine_version).toBe("php8.3");
  });
  it("checks an empty WooCommerce catalog before and after a switch with WPS Hide Login", async () => {
    const r = hiddenRig();
    const products = vi.fn(() => catalog([], "0"));
    await phpUpgradeCommand(r.client, [live], {
      apply: true,
      woocommerce: true,
      wpsHideLogin: true,
      runner: { run: r.admin, shell: vi.fn() },
      fetch: storeProbe(r.probe, products),
      pause: async () => {},
    });
    expect(products).toHaveBeenCalledTimes(2);
    expect(r.admin).toHaveBeenCalledTimes(2);
    expect(r.versions).toEqual(["8.4"]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("WooCommerce"));
  });
  it.each([
    ["an HTTP error", () => new Response("error", { status: 500 })],
    ["a redirect", () => Response.redirect("https://other.test")],
    ["a cache hit", () => catalog([], "0", "HIT")],
    ["no cache header", () => Response.json([])],
    ["no total", () => Response.json([], { headers: { "x-kinsta-cache": "BYPASS" } })],
    ["an invalid total", () => catalog([], "-1")],
    ["HTML", () => new Response("<html>unavailable</html>")],
    ["an error object", () => catalog({ code: "rest_error" }, "0")],
    ["missing items", () => catalog([], "1")],
    ["an unexpected product", () => catalog([{ id: 1 }], "0")],
    ["excess items", () => catalog([{ id: 1 }, { id: 2 }], "9")],
    ["a null item", () => catalog([null], "1")],
    ["an invalid product", () => catalog([{ id: "1" }], "3")],
    ["a zero ID", () => catalog([{ id: 0 }], "1")],
  ] as const)("stops before backup on %s from the Store API", async (_, products) => {
    const r = rig();
    await expect(
      phpUpgradeCommand(r.client, [live], {
        apply: true,
        woocommerce: true,
        fetch: storeProbe(r.probe, products),
      }),
    ).rejects.toThrow(/WooCommerce|HTTP/);
    expect(r.writes).toEqual([]);
  });
  it("rolls back and verifies the Store API again when only the new PHP runtime fails", async () => {
    const r = rig();
    const products = vi.fn(() =>
      r.env.container_info?.php_engine_version === "php8.4"
        ? new Response("error", { status: 500 })
        : catalog([{ id: 42 }], "90"),
    );
    await expect(
      phpUpgradeCommand(r.client, [live], {
        apply: true,
        woocommerce: true,
        fetch: storeProbe(r.probe, products),
        pause: async () => {},
      }),
    ).rejects.toThrow(/HTTP 500.*Rollback verified/);
    expect(products).toHaveBeenCalledTimes(5);
    expect(r.versions).toEqual(["8.4", "8.2"]);
  });
  it("verifies the installed WordPress version before and after backup and tolerates an API refresh", async () => {
    const r = hiddenRig();
    r.env.wordpress_version = "6.2.16";
    const ssh = vi.spyOn(Ssh2Runner.prototype, "run").mockImplementation(async () => {
      if (r.writes.length) r.env.wordpress_version = "7.1.5";
      return r.admin();
    });
    await phpUpgradeCommand(r.client, [live], {
      fetch: r.probe,
      wpsHideLogin: true,
      verifyWordpress: "7.1.5",
      apply: true,
      pause: async () => {},
    });
    expect(ssh).toHaveBeenCalledTimes(3);
    expect(ssh.mock.calls[0]![1]).toContain('get_option("db_version")');
    expect(ssh.mock.calls[0]![1]).toContain("is_plugin_active");
    expect(r.versions).toEqual(["8.4"]);
  });
  it("requires a current admin and database check for a standard login after a core update", async () => {
    const r = rig();
    r.env.wordpress_version = "6.1";
    r.env.web_root = "/www/site/public";
    const ssh = vi
      .spyOn(Ssh2Runner.prototype, "run")
      .mockResolvedValueOnce({ code: 0, stdout: "WP_OK example.test 7.2 8.2", stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: "", stderr: "" });
    vi.spyOn(r.client, "getSshConfig").mockResolvedValue({
      host: "ssh.example.test",
      name: "test",
      user: "wp",
      port: "22",
      ssh_command: "",
    });
    vi.spyOn(r.client, "getSshPassword").mockResolvedValue("fixture");
    await expect(
      phpUpgradeCommand(r.client, [live], {
        fetch: r.probe,
        verifyWordpress: "7.2",
        apply: true,
      }),
    ).rejects.toThrow(/admin runtime/);
    expect(ssh.mock.calls[0]![1]).not.toContain("wps-hide-login");
    expect(r.writes).toEqual(["/sites/environments/live-id/manual-backups"]);
  });
  it.each(["6.6.9", "7.2-beta", ""])(
    "rejects invalid expected WordPress version %j before SSH",
    async (verifyWordpress) => {
      const r = hiddenRig();
      await expect(
        phpUpgradeCommand(r.client, [live], { verifyWordpress, apply: true }),
      ).rejects.toThrow(/compatibility/);
      expect(r.config).not.toHaveBeenCalled();
      expect(r.writes).toEqual([]);
    },
  );
  it("rejects a mismatched runtime even if the API reports the expected WordPress version", async () => {
    const r = hiddenRig();
    r.admin.mockResolvedValue({ code: 0, stdout: "WPS_OK example.test 6.1 8.2", stderr: "" });
    await expect(
      phpUpgradeCommand(r.client, [live], {
        verifyWordpress: "7.1.5",
        wpsHideLogin: true,
        apply: true,
        fetch: r.probe,
        runner: { run: r.admin, shell: vi.fn() },
      }),
    ).rejects.toThrow(/admin runtime/);
    expect(r.writes).toEqual([]);
  });
  it.each(["root", "version"])(
    "aborts when the %s changes unexpectedly during backup",
    async (field) => {
      const r = hiddenRig();
      const changed = structuredClone(r.env);
      if (field === "root") changed.web_root = "/www/other/public";
      else changed.wordpress_version = "7.2";
      vi.spyOn(r.client, "listEnvironments").mockResolvedValue([changed]);
      await expect(
        phpUpgradeCommand(r.client, [live], {
          verifyWordpress: "7.1.5",
          wpsHideLogin: true,
          apply: true,
          fetch: r.probe,
          runner: { run: r.admin, shell: vi.fn() },
        }),
      ).rejects.toThrow(/Environment changed/);
      expect(r.versions).toEqual([]);
    },
  );
  it("keeps a login 404 fatal unless WPS Hide Login is explicit", async () => {
    const r = hiddenRig();
    await expect(r.run()).rejects.toThrow(/HTTP 404/);
    expect(r.config).not.toHaveBeenCalled();
    expect(r.writes).toEqual([]);
  });
  it("uses the SSH runner for read-only admin preflight and handles a rejected body cancellation", async () => {
    const r = hiddenRig();
    const ssh = vi.spyOn(Ssh2Runner.prototype, "run").mockResolvedValue({
      code: 0,
      stdout: "WPS_OK example.test 7.1.5 8.2\n",
      stderr: "",
    });
    const probe = r.probe.getMockImplementation()!;
    r.probe.mockImplementation(async (input) => {
      const response = await probe(input);
      if (response.status === 404)
        vi.spyOn(response.body!, "cancel").mockRejectedValue(new Error("closed"));
      return response;
    });
    await phpUpgradeCommand(r.client, [live], { wpsHideLogin: true, fetch: r.probe });
    expect(ssh).toHaveBeenCalledTimes(1);
    expect(r.writes).toEqual([]);
  });
  it("checks the public REST index and admin runtime before and after changing PHP", async () => {
    const r = hiddenRig();
    await r.runHidden();
    expect(r.admin).toHaveBeenCalledTimes(2);
    expect(r.admin).toHaveBeenCalledWith(
      expect.objectContaining({ port: 22 }),
      expect.stringContaining("wps-hide-login/wps-hide-login.php"),
    );
    expect(r.config).toHaveBeenCalledWith("site", "live-id");
    expect(r.probe).toHaveBeenCalledTimes(8);
    expect(r.versions).toEqual(["8.4"]);
  });
  it.each([200, 301, 403, 500])(
    "rejects HTTP %i at the hidden login before any change",
    async (status) => {
      const r = hiddenRig();
      r.controls.status = status;
      await expect(r.runHidden()).rejects.toThrow(/Expected hidden login/);
      expect(r.writes).toEqual([]);
    },
  );
  it.each([
    { cache: "HIT" },
    { home: "https://other.test" },
    { home: null },
    { namespaces: null },
    { namespaces: [] },
  ])("rejects an unverified REST response %j", async (bad) => {
    const r = hiddenRig();
    Object.assign(r.controls, bad);
    await expect(r.runHidden()).rejects.toThrow(/WordPress REST/);
    expect(r.writes).toEqual([]);
  });
  it("checks the remote root before opening SSH", async () => {
    const r = hiddenRig();
    r.env.web_root = "/www/unexpected root/public";
    await expect(r.runHidden(false)).rejects.toThrow(/root/);
    expect(r.config).not.toHaveBeenCalled();
    expect(r.writes).toEqual([]);
  });
  it("requires a successful admin process with the expected domain and versions", async () => {
    const r = hiddenRig();
    r.admin.mockResolvedValueOnce({
      code: 1,
      stdout: "WPS_OK example.test 7.1.5 8.2",
      stderr: "failure",
    });
    await expect(r.runHidden()).rejects.toThrow(/admin runtime/);
    r.admin.mockResolvedValueOnce({ code: 0, stdout: "WPS_OK wrong.test 7.1.5 8.2", stderr: "" });
    await expect(r.runHidden()).rejects.toThrow(/admin runtime/);
    expect(r.writes).toEqual([]);
  });
  it("rechecks admin bootstrap on rollback after a PHP runtime mismatch", async () => {
    const r = hiddenRig();
    r.admin.mockResolvedValue({ code: 0, stdout: "WPS_OK example.test 7.1.5 8.2", stderr: "" });
    await expect(r.runHidden()).rejects.toThrow(/admin runtime.*Rollback verified/);
    expect(r.versions).toEqual(["8.4", "8.2"]);
    expect(r.admin).toHaveBeenCalledTimes(5);
  });
  it("requires exact primary domains and validates all before writing", async () => {
    const r = rig();
    await expect(r.run([live, "example"])).rejects.toThrow(/exact/);
    await expect(r.run([stage])).rejects.toThrow(/exact/);
    await expect(r.run([live], true)).rejects.toThrow(/exact/);
    expect(r.writes).toEqual([]);
  });
  it("skips the target, rejects downgrades and incompatible core", async () => {
    const r = rig();
    r.env.container_info!.php_engine_version = "php8.4";
    await r.run();
    r.env.container_info!.php_engine_version = "php8.5";
    await expect(r.run()).rejects.toThrow(/expected PHP/);
    r.env.container_info!.php_engine_version = "php8.2";
    r.env.wordpress_version = "6.6.2";
    await expect(r.run()).rejects.toThrow(/compatibility/);
    expect(r.writes).toHaveLength(0);
  });
  it("does not infer missing PHP or WordPress versions", async () => {
    const r = rig();
    delete r.env.wordpress_version;
    await expect(r.run()).rejects.toThrow(/unknown version/);
    delete r.env.container_info;
    await expect(r.run()).rejects.toThrow(/found unknown/);
    expect(r.writes).toHaveLength(0);
  });
  it("rejects a pre-existing backup even if its label matches", async () => {
    const r = rig();
    const list = r.client.listBackups.bind(r.client);
    vi.spyOn(r.client, "listBackups")
      .mockResolvedValueOnce([{ id: "new", type: "manual", created_at: 1 }])
      .mockImplementation(list);
    await expect(r.run()).rejects.toThrow(/backup not confirmed/);
    expect(r.versions).toHaveLength(0);
  });
  it("reports a non-Error rejection without a second write", async () => {
    const r = rig();
    vi.spyOn(r.client, "setPhp").mockRejectedValue("connection lost");
    await expect(r.run()).rejects.toThrow(/connection lost.*Source version/);
    expect(r.client.setPhp).toHaveBeenCalledTimes(1);
  });
  it("backs up and changes staging only, preserves opt-out and ignores stale errors", async () => {
    const r = rig();
    await r.run([stage, stage], true);
    expect(r.versions).toEqual(["8.4"]);
    expect(r.env.container_info?.php_engine_version).toEqual("php8.2");
    expect(r.staging.container_info?.php_engine_version).toEqual("php8.4");
    expect(r.writes).toEqual([
      "/sites/environments/test-id/manual-backups",
      "/sites/tools/modify-php-version",
      "/sites/environments/test-id/clear-all-cache",
    ]);
  });
  it.each(["backup", "timeout", "busy"] as const)(
    "does not change PHP on %s failure",
    async (flag) => {
      const r = rig();
      r.flags[flag] = flag !== "backup";
      await expect(r.run()).rejects.toThrow();
      expect(r.versions).toEqual([]);
    },
  );
  it.each(["fatal", "badPage"] as const)(
    "rolls back on %s and stops before the next site",
    async (flag) => {
      const r = rig();
      const next = structuredClone(r.site);
      next.id = "next";
      next.environments[0]!.primaryDomain!.name = "next.test";
      r.site.environments.push({ ...next.environments[0]!, id: "next-id" });
      r.flags[flag] = true;
      r.env.is_opt_out_from_automatic_php_update = null;
      await expect(r.run([live, "next.test"])).rejects.toThrow(/Rollback verified/);
      expect(r.versions).toEqual(["8.4", "8.2"]);
      expect(r.writes.filter((p) => p.includes("clear-all-cache"))).toHaveLength(2);
    },
  );
  it("does not claim recovery on a rejected rollback", async () => {
    const r = rig();
    r.flags.failRollback = true;
    r.flags.fatal = true;
    await expect(r.run()).rejects.toThrow(/Recovery unconfirmed/);
  });
  it("rolls back when only the normal homepage prints PHP deprecations above valid HTML", async () => {
    const r = rig();
    const probe = r.probe.getMockImplementation()!;
    r.probe.mockImplementation(async (input) => {
      const response = await probe(input);
      if (
        String(input) !== `https://${live}/` ||
        r.env.container_info?.php_engine_version !== "php8.4"
      )
        return response;
      const message =
        "<br />\n<b>Deprecated</b>:  Implicitly marking parameter as nullable in <b>/site/plugin.php</b> on line <b>12</b><br />\n";
      return new Response(message.repeat(2) + (await response.text()), {
        headers: response.headers,
      });
    });
    await expect(r.run()).rejects.toThrow(/PHP diagnostic.*Rollback verified/);
    expect(r.versions).toEqual(["8.4", "8.2"]);
  });
  it.each([
    "<b>Warning</b>:  Example in <b>/site/theme.php</b> on line <b>12</b>",
    "<b>Notice</b>:  Example in <b>/site/loader.php</b> on line <b>7</b>",
    "<b>Fatal error</b>:  Uncaught Error in <b>/site/loader.php</b> on line <b>9</b>",
  ])("rejects PHP diagnostics on login before writing (%#)", async (message) => {
    const r = rig();
    const probe = r.probe.getMockImplementation()!;
    r.probe.mockImplementation(async (input) => {
      const response = await probe(input);
      if (!String(input).endsWith("/wp-login.php")) return response;
      return new Response((await response.text()).replace("</body>", message + "</body>"));
    });
    await expect(r.run()).rejects.toThrow(/PHP diagnostic/);
    expect(r.writes).toEqual([]);
  });
  it("allows ordinary page content using the same labels", async () => {
    const r = rig();
    r.probe.mockResolvedValueOnce(
      new Response("<title>Guide</title><body><b>Warning</b>: Deprecated plugin</body>"),
    );
    await r.run([live], false, false);
    expect(r.writes).toEqual([]);
  });
  it("avoids the unsupported purge on uncached standard staging", async () => {
    const r = rig();
    r.staging.is_premium = false;
    r.flags.cacheBypass = true;
    await r.run([stage], true);
    expect(r.writes).toHaveLength(2);
    expect(r.probe).toHaveBeenCalledTimes(6);
  });
  it("only purges page cache on cached standard staging", async () => {
    const r = rig();
    r.staging.is_premium = false;
    await r.run([stage], true);
    expect(r.writes.at(-1)).toBe("/sites/tools/clear-cache");
  });
  it("rolls back if the staging cache stops bypassing", async () => {
    const r = rig();
    r.staging.is_premium = false;
    r.flags.cacheBypass = true;
    r.flags.cacheEnabledAfter = true;
    await expect(r.run([stage], true)).rejects.toThrow(
      /Staging cache state changed.*Rollback verified/,
    );
  });
  it.each([403, 503, 302])("stops on preflight HTTP %i before backup", async (status) => {
    const r = rig();
    r.probe.mockResolvedValueOnce(new Response("blocked", { status }));
    await expect(r.run()).rejects.toThrow("HTTP " + status);
    expect(r.writes).toEqual([]);
  });
  it.each(["HIT", "STALE", "UPDATING", "unknown", "MISS, HIT", ""])(
    "requires an origin response before any write (cache status %j)",
    async (status) => {
      const r = rig();
      const html = "<title>OK</title><body>cached</body>";
      const headers = new Headers();
      if (status) headers.set("x-kinsta-cache", status);
      r.probe
        .mockResolvedValueOnce(new Response(html))
        .mockResolvedValueOnce(new Response(html, { headers }));
      await expect(r.run()).rejects.toThrow(/uncached homepage/);
      expect(r.writes).toHaveLength(0);
    },
  );
  it("accepts an expired cache entry refreshed by the origin", async () => {
    const r = rig();
    const probe = r.probe.getMockImplementation()!;
    r.probe.mockImplementation(async (input) => {
      const response = await probe(input);
      response.headers.set(
        "x-kinsta-cache",
        String(input).includes("kinstahealth") ? "expired" : "HIT",
      );
      return response;
    });
    await r.run();
    expect(r.versions).toEqual(["8.4"]);
  });
  it("rolls back if the origin can no longer be verified after switching", async () => {
    const r = rig();
    const probe = r.probe.getMockImplementation()!;
    r.probe.mockImplementation(async (input) => {
      const response = await probe(input);
      if (r.env.container_info?.php_engine_version === "php8.4")
        response.headers.delete("x-kinsta-cache");
      return response;
    });
    await expect(r.run()).rejects.toThrow(/uncached homepage.*Rollback verified/);
    expect(r.versions).toEqual(["8.4", "8.2"]);
  });
  it("checks identity again after backup", async () => {
    const r = rig();
    vi.spyOn(r.client, "listEnvironments").mockResolvedValue([r.staging]);
    await expect(r.run()).rejects.toThrow(/Environment changed/);
    expect(r.versions).toHaveLength(0);
  });
  it("rejects a missing operation ID and does not overwrite another change", async () => {
    const r = rig();
    vi.spyOn(r.client, "setPhp").mockImplementation(async () => {
      r.env.container_info!.php_engine_version = "php8.5";
      return "";
    });
    await expect(r.run()).rejects.toThrow(/No PHP operation ID.*Unexpected PHP/);
    expect(r.client.setPhp).toHaveBeenCalledTimes(1);
  });
  it("checks the resulting PHP version even when the API reports success", async () => {
    const r = rig();
    vi.spyOn(r.client, "setPhp").mockResolvedValue("change");
    await expect(r.run()).rejects.toThrow(/Could not confirm PHP.*Source version/);
    expect(r.client.setPhp).toHaveBeenCalledTimes(1);
  });
  it("never races a still-running operation", async () => {
    const r = rig();
    vi.spyOn(r.client, "setPhp").mockImplementation(async () => {
      r.env.is_blocked = true;
      throw new TypeError("fetch failed");
    });
    await expect(r.run()).rejects.toThrow(/Recovery unconfirmed.*still busy/);
    expect(r.client.setPhp).toHaveBeenCalledTimes(1);
  });
  it("rejects a changed page title and tolerates a lost log read during rollback", async () => {
    const r = rig();
    const probe = r.probe.getMockImplementation()!;
    r.probe.mockImplementation(async (input) =>
      r.env.container_info?.php_engine_version === "php8.4"
        ? new Response('<title>Offline</title><body><input name="log"></body>', {
            headers: { "x-kinsta-cache": "MISS" },
          })
        : probe(input),
    );
    vi.spyOn(r.client, "getLogs")
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce([]);
    await expect(r.run()).rejects.toThrow(/Unexpected change in page titles.*Rollback verified/);
    expect(r.versions).toEqual(["8.4", "8.2"]);
  });
});
