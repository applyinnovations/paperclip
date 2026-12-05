import {
  PLUGIN_RPC_ERROR_CODES,
  type PluginWakeRefusalData,
  type PluginWakeRefusalReason,
} from "@paperclipai/plugin-sdk";

/**
 * The host declined a plugin's issue wake request for an expected reason.
 *
 * This is an outcome, not a fault: the worker manager logs it below `error`
 * and returns it to the worker as `WAKE_REFUSED` with {@link data}, so the
 * plugin can tell "refused, don't retry" from "failed, retry". `message`
 * keeps the text earlier hosts sent, which deployed plugins match on.
 */
export class PluginWakeRefusedError extends Error {
  override readonly name = "PluginWakeRefusedError";
  readonly code = PLUGIN_RPC_ERROR_CODES.WAKE_REFUSED;
  readonly data: PluginWakeRefusalData;

  constructor(message: string, data: Omit<PluginWakeRefusalData, "kind">) {
    super(message);
    this.data = { kind: "wake_refused", ...data };
  }

  get reason(): PluginWakeRefusalReason {
    return this.data.reason;
  }
}

export function isPluginWakeRefusedError(err: unknown): err is PluginWakeRefusedError {
  return err instanceof PluginWakeRefusedError;
}
