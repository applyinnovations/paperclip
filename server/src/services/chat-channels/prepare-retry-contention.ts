import { conflict } from "../../errors.js";
import { isExternalChatWaitAuthorizationContention } from "../native-runtime/chat-attachment-reuse.js";
import { NativeChatReviewPresentationContentionError } from "../native-runtime/native-chat-review-presentation.js";
import { isTransientLockContention } from "../transient-lock-contention.js";

export const CHAT_RETRY_PREPARATION_CONTENTION_ATTEMPTS = 6;
export const CHAT_RETRY_PREPARATION_BASE_DELAY_MS = 50;
export const CHAT_RETRY_PREPARATION_MAX_DELAY_MS = 400;

export function isChatRetryPreparationContention(error: unknown): boolean {
  return (
    isTransientLockContention(error) ||
    error instanceof NativeChatReviewPresentationContentionError ||
    isExternalChatWaitAuthorizationContention(error)
  );
}

export async function retryChatRetryPreparationContention<T>(
  runAttempt: () => Promise<T>,
  options: {
    attempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    sleep?: (ms: number) => Promise<void>;
    exhaustedMessage?: string;
    exhaustedCode?: string;
  } = {},
): Promise<T> {
  const attempts = options.attempts ?? CHAT_RETRY_PREPARATION_CONTENTION_ATTEMPTS;
  const baseDelayMs = options.baseDelayMs ?? CHAT_RETRY_PREPARATION_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? CHAT_RETRY_PREPARATION_MAX_DELAY_MS;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await runAttempt();
    } catch (error) {
      if (!isChatRetryPreparationContention(error)) throw error;
      if (attempt >= attempts) {
        throw conflict(
          options.exhaustedMessage ??
            "Recovery resolution is temporarily busy due to concurrent lock contention. Try again.",
          {
            code: options.exhaustedCode ?? "recovery_resolution_busy",
            retryable: true,
          },
        );
      }
      const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      await sleep(delayMs);
    }
  }
}
