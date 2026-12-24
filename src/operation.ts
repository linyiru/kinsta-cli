import pc from "picocolors";
import type { KinstaClient } from "./api.ts";

/** An async operation finished with a non-2xx status, or never finished. */
export class OperationFailedError extends Error {
  /** The operation's final status. A polling timeout has no final status. */
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "OperationFailedError";
    this.status = status;
  }
}

export interface AwaitOperationOptions {
  intervalMs?: number;
  maxAttempts?: number;
}

/**
 * Poll an operation to completion and print one line for it. Throws when it
 * fails or outlasts the poll window, so a multi-step command stops before
 * building on a step that did not land.
 */
export async function awaitOperation(
  client: KinstaClient,
  operationId: string,
  label: string,
  opts: AwaitOperationOptions = {},
): Promise<void> {
  const result = await client.waitForOperation(operationId, opts);
  if (result.timedOut) {
    throw new OperationFailedError(
      `${label}: still running after the poll window (${operationId}). Check MyKinsta.`,
    );
  }
  if (result.status < 200 || result.status >= 300) {
    const reason = result.data?.message ?? result.message;
    throw new OperationFailedError(
      `${label}: failed (${result.status}) — ${reason}`,
      result.status,
    );
  }
  console.log(pc.green("✓") + ` ${label} ` + pc.dim(result.message));
}
