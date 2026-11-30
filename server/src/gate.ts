import { ForbiddenError } from "./errors.js";
import type { Config } from "./config.js";

/** Destructive operations need the config flag AND an `X-Confirm: <deviceId>` header. */
export function assertDestructiveAllowed(
  config: Pick<Config, "ZKB_ALLOW_DESTRUCTIVE">,
  confirmHeader: unknown,
  deviceId: string,
  what: string
): void {
  if (config.ZKB_ALLOW_DESTRUCTIVE !== "true") {
    throw new ForbiddenError(`Destructive operations are disabled (${what}); set ZKB_ALLOW_DESTRUCTIVE=true`);
  }
  if (confirmHeader !== deviceId) {
    throw new ForbiddenError(`${what} requires header X-Confirm: ${deviceId}`);
  }
}
