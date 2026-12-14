import { deliveryStatus } from "./thread-delivery.js";

export function linkedAvailability({ running, busy, disconnected, authentication, elsewhere, restricted, limit } = {}) {
  if (restricted) return "restricted";
  if (elsewhere) return "elsewhere";
  if (authentication) return "authentication";
  if (disconnected) return "disconnected";
  if (running === false) return "stopped";
  if (limit) return "limit";
  if (busy) return "busy";
}

const retryable = new Set(["busy", "limit", "elsewhere", "changed"]);
const needsAction = new Set(["stopped", "disconnected", "authentication", "restricted", "unavailable"]);

// Use only at a call site that knows it has not submitted a prompt.
export function beforeLinkedSubmission(code) {
  return Object.assign(Error(deliveryStatus(code)), { code, beforeSubmission: true });
}

export function blockedBeforeSubmission(error) {
  if (error?.beforeSubmission !== true) return;
  if (retryable.has(error.code)) return { code: error.code, awaitAction: false };
  if (needsAction.has(error.code)) return { code: error.code, awaitAction: true };
}
