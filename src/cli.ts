import pc from "picocolors";
import { KinstaApiError } from "./api.ts";
import { UnknownMetricError } from "./analytics.ts";
import { AnalyticsUsageError } from "./commands/analytics.ts";
import { CloneError } from "./commands/clone.ts";
import { DnsUsageError } from "./commands/dns.ts";
import { DomainNotFoundError } from "./commands/domain.ts";
import { ConfigError } from "./config.ts";
import { OperationFailedError } from "./operation.ts";
import { SiteResolutionError } from "./resolve.ts";
import { WpCommandError } from "./wpcli.ts";
import { buildProgram } from "./program.ts";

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

async function main(): Promise<void> {
  const program = buildProgram();
  await program.parseAsync(process.argv);
}

main().catch(handleError);
