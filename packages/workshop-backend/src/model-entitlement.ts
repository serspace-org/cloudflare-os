import type { UserModelEntitlement } from "./storage-schema/user-storage.js";

/** Bounds on a stored policy, not default grants or a deployment's usage allowance. */
export const MAX_ENTITLEMENT_MODELS = 500;
export const MAX_ENTITLEMENT_MODEL_ID_LENGTH = 200;
export const MAX_ENTITLEMENT_DAILY_CALLS = 1_000_000;

/**
 * Validate before writing and copy only policy fields. Null explicitly clears the policy;
 * an empty allowlist is a policy that denies every model, not a request to clear it.
 * This is not an authorization or catalog check: the admin facade must perform those separately.
 */
export function sanitizeModelEntitlement(value: UserModelEntitlement | null): UserModelEntitlement | null {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Invalid model entitlement.");
  }
  const { allowedModelIds, dailyCallLimit } = value;
  if (!Array.isArray(allowedModelIds) || allowedModelIds.length > MAX_ENTITLEMENT_MODELS) {
    throw new TypeError("Invalid allowed model IDs.");
  }
  // Iteration, rather than Array.some(), also rejects holes in a sparse array.
  for (const id of allowedModelIds) {
    // \p{Cc} names every Unicode control character (C0, DEL and C1) without spelling the code
    // points out, which would trip no-control-regex.
    if (typeof id !== "string" || id.length === 0 || id.length > MAX_ENTITLEMENT_MODEL_ID_LENGTH ||
        id.trim() !== id || /\p{Cc}/u.test(id)) {
      throw new TypeError("Invalid allowed model IDs.");
    }
  }
  if (new Set(allowedModelIds).size !== allowedModelIds.length) {
    throw new TypeError("Duplicate allowed model IDs.");
  }
  if (!Number.isSafeInteger(dailyCallLimit) || dailyCallLimit < 0 ||
      dailyCallLimit > MAX_ENTITLEMENT_DAILY_CALLS) {
    throw new TypeError("Daily call limit must be a whole number from 0 to 1,000,000.");
  }
  return { allowedModelIds: [...allowedModelIds], dailyCallLimit };
}
