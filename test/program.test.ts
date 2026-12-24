import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { buildProgram } from "../src/program.ts";
import { KinstaClient } from "../src/api.ts";
import { sshCommand } from "../src/commands/ssh.ts";
import { FakeSshRunner } from "./mocks/ssh.ts";
import sites from "./fixtures/sites.json";
import { http, HttpResponse } from "msw";
import { BASE } from "./mocks/handlers.ts";
import { server } from "./mocks/server.ts";

function healthyPage() {
  return HttpResponse.html('<title>Example</title><body><input name="log"></body>', {
    headers: { "x-kinsta-cache": "BYPASS" },
  });
}

async function run(...args: string[]) {
  const cli = buildProgram().exitOverride();
  await cli.parseAsync(args, { from: "user" });
  return vi.mocked(console.log).mock.calls.flat().join("\n");
}
describe("CLI dispatch", () => {
  beforeEach(() => {
    vi.stubEnv("KINSTA_API_KEY", "test-key");
    vi.stubEnv("KINSTA_COMPANY_ID", "test-company");
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it("uses the package version", () => expect(buildProgram().version()).toBe(pkg.version));
  it("rejects a staging domain unless --staging is explicit", async () => {
    await expect(
      run("php", "upgrade", "staging-charliesite.kinsta.cloud", "--apply"),
    ).rejects.toThrow(/exact primary/);
  });
  it("requires an exact homepage redirect when --expect-home-301 is set", async () => {
    const fixture = structuredClone(sites);
    const env = fixture.company.sites[2]!.environments[0]!;
    env.wordpress_version = "7.2";
    server.use(
      http.get(BASE + "/sites", () => HttpResponse.json(fixture)),
      http.get("https://staging-charliesite.kinsta.cloud/*", healthyPage),
    );
    await expect(
      run(
        "php",
        "upgrade",
        "--staging",
        "--expect-home-301",
        "https://other.test/",
        env.primaryDomain.name,
      ),
    ).rejects.toThrow(/Expected HTTP 301/);
  });
  it("checks that --wordpress-host is attached to the selected environment", async () => {
    const fixture = structuredClone(sites);
    const env = fixture.company.sites[2]!.environments[0]!;
    server.use(http.get(BASE + "/sites", () => HttpResponse.json(fixture)));
    await expect(
      run(
        "php",
        "upgrade",
        "--staging",
        "--wordpress-host",
        "unlisted.example.test",
        env.primaryDomain.name,
      ),
    ).rejects.toThrow(/exact secondary domain/);
  });
  it("rejects conflicting primary and secondary WordPress URL options", async () => {
    await expect(
      run(
        "php",
        "upgrade",
        "--wp-cli-primary-url",
        "--wordpress-host",
        "blog.example.test",
        "example.test",
      ),
    ).rejects.toThrow(/--wp-cli-primary-url.*--wordpress-host/);
  });
  it("only enables the hidden login check with the explicit CLI flag", async () => {
    const fixture = structuredClone(sites);
    const env = fixture.company.sites[2]!.environments[0]!;
    env.wordpress_version = "7.2";
    server.use(
      http.get(BASE + "/sites", () => HttpResponse.json(fixture)),
      http.get("https://staging-charliesite.kinsta.cloud/*", healthyPage),
    );
    await expect(
      run("php", "upgrade", "--staging", "--wps-hide-login", env.primaryDomain.name),
    ).rejects.toThrow(/Expected hidden login/);
  });
  it("passes the expected WordPress version to the PHP upgrade preflight", async () => {
    const fixture = structuredClone(sites);
    const env = fixture.company.sites[2]!.environments[0]!;
    env.wordpress_version = "7.2";
    server.use(http.get(BASE + "/sites", () => HttpResponse.json(fixture)));
    await expect(
      run("php", "upgrade", "--staging", "--verify-wordpress", "6.5", env.primaryDomain.name),
    ).rejects.toThrow(/compatibility.*6.5/);
  });
  it("preflights staging on PHP 8.3 only when --from 8.3 is explicit", async () => {
    const fixture = structuredClone(sites);
    const env = fixture.company.sites[2]!.environments[0]!;
    env.wordpress_version = "7.2";
    env.container_info.php_engine_version = "php8.3";
    const create = vi.spyOn(KinstaClient.prototype, "createManualBackup");
    server.use(
      http.get(BASE + "/sites", () => HttpResponse.json(fixture)),
      http.get(BASE + "/sites/environments/" + env.id + "/backups", () =>
        HttpResponse.json({ environment: { backups: [] } }),
      ),
      http.get("https://staging-charliesite.kinsta.cloud/*", healthyPage),
    );
    const args = ["php", "upgrade", "--staging", env.primaryDomain.name];
    await expect(run(...args)).rejects.toThrow(/expected PHP 8.2, found php8.3/);
    expect(await run(...args, "--from", "8.3")).toMatch(/Preflight passed/);
    expect(create).not.toHaveBeenCalled();
  });
  it("stops the staging preflight when --woocommerce encounters a broken catalog", async () => {
    const fixture = structuredClone(sites);
    const env = fixture.company.sites[2]!.environments[0]!;
    env.wordpress_version = "7.2";
    server.use(
      http.get(BASE + "/sites", () => HttpResponse.json(fixture)),
      http.get("https://staging-charliesite.kinsta.cloud/*", ({ request }) => {
        const route = new URL(request.url).searchParams.get("rest_route");
        if (route === "/wc/store/v1/products") return new HttpResponse(null, { status: 500 });
        return healthyPage();
      }),
    );
    await expect(
      run("php", "upgrade", "--staging", "--woocommerce", env.primaryDomain.name),
    ).rejects.toThrow(/products.*HTTP 500/);
  });
  it("dispatches a read-only staging preflight by default", async () => {
    const fixture = structuredClone(sites);
    const env = fixture.company.sites[2]!.environments[0]!;
    env.wordpress_version = "7.2";
    const seen: string[] = [];
    server.use(
      http.get(BASE + "/sites", () => HttpResponse.json(fixture)),
      http.get(BASE + "/sites/environments/" + env.id + "/backups", () =>
        HttpResponse.json({ environment: { backups: [] } }),
      ),
      http.get("https://staging-charliesite.kinsta.cloud/*", ({ request }) => {
        seen.push(new URL(request.url).pathname);
        return healthyPage();
      }),
    );
    expect(await run("php", "upgrade", "--staging", env.primaryDomain.name)).toMatch(
      /Preflight passed/,
    );
    expect(seen).toEqual(["/", "/", "/wp-login.php"]);
    const create = vi
      .spyOn(KinstaClient.prototype, "createManualBackup")
      .mockRejectedValue(new Error("quota reached"));
    await expect(
      run("php", "upgrade", env.primaryDomain.name, "--staging", "--apply"),
    ).rejects.toThrow(/quota reached/);
    expect(create).toHaveBeenCalledWith(env.id, expect.stringMatching(/^php84-/));
  });
  it("shows primary domains and PHP versions and supports raw JSON", async () => {
    const list = await run("sites");
    expect(list).toMatch(/example-charlie.com/);
    expect(list).not.toContain("staging-charliesite");
    expect(list).toContain("php8.2");
    vi.mocked(console.log).mockClear();
    expect(JSON.parse(await run("sites", "--json"))).toEqual(sites.company.sites);
  });
  it("queues a restart on the live environment", async () => {
    expect(await run("php", "restart", "charliesite")).toMatch(/PHP restart queued/);
  });
  it("distinguishes a known fatal from a clean log", async () => {
    expect(await run("diagnose", "alphasite")).toContain("HEALTHY");
    expect(await run("diagnose", "bravosite", "--lines", "50")).toContain("wp-rocket-php8");
  });
  it("routes cache flags to each layer", async () => {
    const out = await run("cache", "clear", "alphasite", "--cdn", "--edge");
    expect(out).toContain("site cache clear");
    expect(out).toContain("CDN cache clear");
    expect(out).toContain("edge cache clear");
  });
  it("reports blank health checks separately in the JSON output", async () => {
    server.use(http.get("https://example-*.com/", () => HttpResponse.text("   ")));
    const result = JSON.parse(
      await run("health", "--json", "--only", "blank", "--concurrency", "1"),
    );
    expect(result).toHaveLength(3);
    expect(result[0].category).toBe("blank");
  });
  it("summarizes server errors, blocked pages and successes in the health table", async () => {
    server.use(
      http.get("https://example-alpha.com/", () => HttpResponse.html("<p>alive</p>")),
      http.get("https://example-bravo.com/", () => HttpResponse.text("blocked", { status: 403 })),
      http.get("https://example-charlie.com/", () => HttpResponse.text("down", { status: 503 })),
    );
    const out = await run("health");
    expect(out).toContain("OK: 1");
    expect(out).toContain("SERVER ERROR: 1");
    expect(out).toContain("FORBIDDEN: 1");
  });
  it("propagates the SSH exit code and keeps the remote command intact", async () => {
    const runner = new FakeSshRunner({ code: 3, stdout: "", stderr: "" });
    const client = new KinstaClient({ apiKey: "fixture", companyId: "company" });
    expect(await sshCommand(client, "bravosite", { runner, exec: "wp core version" })).toBe(3);
    expect(runner.calls[0]?.command).toBe("wp core version");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await sshCommand(client, "bravosite", { runner })).toBe(0);
    expect(runner.calls[1]?.command).toBe("<shell>");
  });
});
