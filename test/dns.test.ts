import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { KinstaClient } from "../src/api.ts";
import {
  dnsAddCommand,
  dnsRecordsCommand,
  dnsRmCommand,
  dnsSetCommand,
  DnsUsageError,
  dnsZonesCommand,
  encodeValue,
  parseTtl,
  qualifyName,
} from "../src/commands/dns.ts";
import { OperationFailedError } from "../src/operation.ts";
import type { ZoneRecord } from "../src/types.ts";
import { BASE } from "./mocks/handlers.ts";
import { server } from "./mocks/server.ts";

const ZONE_ID = "z1111111-1111-4111-8111-111111111111";

function makeClient() {
  return new KinstaClient({
    apiKey: "test-key",
    companyId: "company-123",
    baseDelayMs: 1,
    sleep: () => Promise.resolve(),
  });
}

function output(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");
}

describe("qualifyName", () => {
  it.each([
    ["@", "example.com"],
    ["www", "www.example.com"],
    ["WWW.Example.com", "www.example.com"],
    ["example.com", "example.com"],
    ["_acme-challenge.shop", "_acme-challenge.shop.example.com"],
    ["other.org.", "other.org"],
  ])("%s → %s", (input, expected) => {
    expect(qualifyName(input, "example.com")).toBe(expected);
  });
});

describe("encodeValue", () => {
  it("quotes a bare TXT value", () => {
    expect(encodeValue("TXT", "v=DMARC1; p=none;")).toBe('"v=DMARC1; p=none;"');
  });
  it("keeps a value already quoted", () => {
    expect(encodeValue("TXT", '"a" "b"')).toBe('"a" "b"');
  });
  it("splits a TXT value longer than 255 characters", () => {
    const long = "k".repeat(300);
    expect(encodeValue("TXT", long)).toBe(`"${"k".repeat(255)}" "${"k".repeat(45)}"`);
  });
  it("escapes inner quotes", () => {
    expect(encodeValue("TXT", 'say "hi"')).toBe('"say \\"hi\\""');
  });
  it("leaves other types alone", () => {
    expect(encodeValue("CNAME", "target.example.net")).toBe("target.example.net");
  });
});

describe("parseTtl", () => {
  it("accepts whole seconds at or above the minimum", () => {
    expect(parseTtl("300")).toBe(300);
    expect(parseTtl(undefined)).toBeUndefined();
  });
  it.each(["60", "abc", "3600.5"])("rejects %s", (v) => {
    expect(() => parseTtl(v)).toThrow(DnsUsageError);
  });
});

describe("dns commands", () => {
  let log: ReturnType<typeof vi.spyOn>;
  let records: ZoneRecord[];
  let writes: { method: string; path: string; body: unknown }[];

  beforeEach(() => {
    log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    records = [
      { type: "A", name: "example.com.", ttl: 3600, resource_records: [{ value: "192.0.2.1" }] },
      {
        type: "TXT",
        name: "example.com.",
        ttl: 300,
        resource_records: [{ value: '"v=spf1 -all"' }, { value: '"google-site-verification=x"' }],
      },
    ];
    writes = [];
    const record =
      (verb: string) =>
      async ({ request }: { request: Request }) => {
        writes.push({
          method: request.method,
          path: new URL(request.url).pathname,
          body: await request.json(),
        });
        return HttpResponse.json(
          { operation_id: `domains:${verb}-dns-record-1`, message: "in progress", status: 202 },
          { status: 202 },
        );
      };
    server.use(
      http.get(`${BASE}/domains`, ({ request }) => {
        expect(new URL(request.url).searchParams.get("company")).toBe("company-123");
        return HttpResponse.json({
          company: {
            domains: [{ id: ZONE_ID, name: "example.com", site_id: null, is_active: true }],
          },
        });
      }),
      http.get(`${BASE}/domains/:id/dns-records`, () =>
        HttpResponse.json({ domain: { dns_records: records } }),
      ),
      http.post(`${BASE}/domains/:id/dns-records`, record("create")),
      http.put(`${BASE}/domains/:id/dns-records`, record("update")),
      http.delete(`${BASE}/domains/:id/dns-records`, record("delete")),
      http.get(`${BASE}/operations/:id`, () =>
        HttpResponse.json({ status: 200, message: "Successfully finished request." }),
      ),
    );
  });

  it("lists zones", async () => {
    await dnsZonesCommand(makeClient());
    expect(output(log)).toContain("example.com");
    expect(output(log)).toContain(ZONE_ID);
  });

  it("lists records one value per row, filtered by type", async () => {
    await dnsRecordsCommand(makeClient(), "Example.com.", { type: "txt" });
    const text = output(log);
    expect(text).toContain("v=spf1 -all");
    expect(text).toContain("google-site-verification=x");
    expect(text).not.toContain("192.0.2.1");
  });

  it("points a host typed for a zone at its zone", async () => {
    await expect(dnsRecordsCommand(makeClient(), "www.example.com")).rejects.toThrow(
      "Did you mean the zone example.com?",
    );
  });

  it("creates a record with a qualified name and default TTL", async () => {
    await dnsAddCommand(makeClient(), "example.com", "cname", "www", ["example.com"]);
    expect(writes).toEqual([
      {
        method: "POST",
        path: `/v2/domains/${ZONE_ID}/dns-records`,
        body: {
          type: "CNAME",
          name: "www.example.com",
          ttl: 3600,
          resource_records: [{ value: "example.com" }],
        },
      },
    ]);
  });

  it("refuses to add a record that exists", async () => {
    await expect(
      dnsAddCommand(makeClient(), "example.com", "A", "@", ["192.0.2.9"]),
    ).rejects.toThrow("Use `kinsta dns set`");
    expect(writes).toEqual([]);
  });

  it("refuses a name outside the zone", async () => {
    await expect(
      dnsAddCommand(makeClient(), "example.com", "A", "other.org.", ["192.0.2.9"]),
    ).rejects.toThrow("outside the zone");
  });

  it("sends only the difference when setting values", async () => {
    await dnsSetCommand(makeClient(), "example.com", "TXT", "@", [
      "v=spf1 include:_spf.example.net -all",
      "google-site-verification=x",
    ]);
    expect(writes.map((w) => w.body)).toEqual([
      {
        type: "TXT",
        name: "example.com.",
        ttl: 300,
        new_resource_records: [{ value: '"v=spf1 include:_spf.example.net -all"' }],
        removed_resource_records: [{ value: '"v=spf1 -all"' }],
      },
    ]);
  });

  it("treats a bare TXT value as equal to its stored quoted form", async () => {
    await dnsSetCommand(makeClient(), "example.com", "TXT", "@", [
      "v=spf1 -all",
      "google-site-verification=x",
    ]);
    expect(writes).toEqual([]);
  });

  it("quotes a new TXT record's value", async () => {
    await dnsAddCommand(makeClient(), "example.com", "TXT", "_dmarc", ["v=DMARC1; p=none;"]);
    expect(writes.map((w) => w.body)).toEqual([
      {
        type: "TXT",
        name: "_dmarc.example.com",
        ttl: 3600,
        resource_records: [{ value: '"v=DMARC1; p=none;"' }],
      },
    ]);
  });

  it("does nothing when the record already holds the values", async () => {
    await dnsSetCommand(makeClient(), "example.com", "A", "@", ["192.0.2.1"]);
    expect(writes).toEqual([]);
    expect(output(log)).toContain("already holds");
  });

  it("changes only the TTL when the values match", async () => {
    await dnsSetCommand(makeClient(), "example.com", "A", "@", ["192.0.2.1"], { ttl: 600 });
    expect(writes.map((w) => w.body)).toEqual([{ type: "A", name: "example.com.", ttl: 600 }]);
  });

  it("refuses to set a record that does not exist", async () => {
    await expect(
      dnsSetCommand(makeClient(), "example.com", "AAAA", "@", ["2001:db8::1"]),
    ).rejects.toThrow("Use `kinsta dns add`");
  });

  it("deletes with --yes", async () => {
    await dnsRmCommand(makeClient(), "example.com", "a", "@", { yes: true });
    expect(writes).toEqual([
      {
        method: "DELETE",
        path: `/v2/domains/${ZONE_ID}/dns-records`,
        body: { type: "A", name: "example.com." },
      },
    ]);
  });

  it("refuses to delete without --yes and no TTY", async () => {
    await expect(
      dnsRmCommand(makeClient(), "example.com", "A", "@", { interactive: false }),
    ).rejects.toThrow("without --yes");
    expect(writes).toEqual([]);
  });

  it("does not poll when the API returns no operation id", async () => {
    server.use(
      http.post(`${BASE}/domains/:id/dns-records`, () =>
        HttpResponse.json(
          { message: "Creating a domain DNS record in progress", status: 202 },
          { status: 202 },
        ),
      ),
      http.get(`${BASE}/operations/:id`, () => {
        throw new Error("must not poll");
      }),
    );
    await dnsAddCommand(makeClient(), "example.com", "A", "new", ["192.0.2.5"]);
    expect(output(log)).toContain("check MyKinsta");
  });

  it("surfaces a failed operation", async () => {
    server.use(
      http.get(`${BASE}/operations/:id`, () =>
        HttpResponse.json({
          status: 500,
          message: "Operation failed! Please refer to `data` for more details.",
          data: { status: 500, message: "Invalid record value" },
        }),
      ),
    );
    const run = dnsAddCommand(makeClient(), "example.com", "A", "bad", ["nope"]);
    await expect(run).rejects.toBeInstanceOf(OperationFailedError);
    await expect(run).rejects.toMatchObject({ status: 500 });
    await expect(run).rejects.toThrow("Invalid record value");
  });
});
