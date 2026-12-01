import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { sanitizeModelEntitlement } from "../src/model-entitlement.js";
import type { UserModelEntitlement } from "../src/storage-schema/user-storage.js";
import type { UserDurableObject } from "../src/user.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

// Exercise invalid values from runtime callers, not just TypeScript callers.
const sanitize = (value: unknown) => sanitizeModelEntitlement(value as UserModelEntitlement | null);

describe("model entitlement validation", () => {
  it("distinguishes an absent policy from a deny-all policy", () => {
    expect(sanitize(null)).toBeNull();
    expect(sanitize({ allowedModelIds: [], dailyCallLimit: 0 }))
        .toEqual({ allowedModelIds: [], dailyCallLimit: 0 });
  });

  it("copies only policy fields without changing model identities", () => {
    const input = { allowedModelIds: ["Provider/Model", "provider/model"], dailyCallLimit: 12, extra: true };
    const result = sanitize(input)!;
    expect(result).toEqual({ allowedModelIds: ["Provider/Model", "provider/model"], dailyCallLimit: 12 });
    expect(result.allowedModelIds).not.toBe(input.allowedModelIds);
    input.allowedModelIds.push("another");
    expect(result.allowedModelIds).toHaveLength(2);
  });

  it.each([undefined, false, 1, "policy", [], {}])("rejects malformed policy %j", value => {
    expect(() => sanitize(value)).toThrow(TypeError);
  });

  it.each([
    undefined, "model", [""], [" "], [" model"], ["model "], ["model\nname"],
    ["model\u0000name"], ["model\u007fname"], [4], ["same", "same"],
    ["x".repeat(201)], Array.from({ length: 501 }, (_, i) => `model-${i}`),
    new Array(1),
  ].map(allowedModelIds => ({ allowedModelIds })))("rejects invalid model IDs (case %#)", ({ allowedModelIds }) => {
    expect(() => sanitize({ allowedModelIds, dailyCallLimit: 1 })).toThrow(TypeError);
  });

  it.each([undefined, null, "1", -1, 0.5, NaN, Infinity, 1_000_001, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid daily cap %s", dailyCallLimit => {
      expect(() => sanitize({ allowedModelIds: ["model"], dailyCallLimit })).toThrow(TypeError);
    });

  it("accepts the policy size bounds", () => {
    const policy = {
      allowedModelIds: Array.from({ length: 500 }, (_, i) => `${i}`.padEnd(200, "x")),
      dailyCallLimit: 1_000_000,
    };
    expect(sanitize(policy)).toEqual(policy);
  });
});

describe("User Durable Object entitlement persistence", () => {
  it("keeps the saved policy after invalid updates and clears only on explicit null", async () => {
    const stub = env.TEST_USER.getByName(`entitlement-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async user => {
      const policy = { allowedModelIds: ["approved-model"], dailyCallLimit: 12 };
      expect(user.getModelEntitlement()).toBeNull();
      user.setModelEntitlement(policy);
      expect(() => user.setModelEntitlement({ ...policy, dailyCallLimit: -1 })).toThrow();
      expect(() => user.setModelEntitlement({ ...policy, allowedModelIds: [" "] })).toThrow();
      expect(user.getModelEntitlement()).toEqual(policy);
    });
    await runInDurableObject(stub, async user => {
      expect(user.getModelEntitlement()).toEqual({ allowedModelIds: ["approved-model"], dailyCallLimit: 12 });
      await expect(user.getChatContext("not-approved"))
          .rejects.toThrow("This model is not enabled for your account.");
      user.setModelEntitlement({ allowedModelIds: [], dailyCallLimit: 0 });
      await expect(user.getChatContext("approved-model"))
          .rejects.toThrow("This model is not enabled for your account.");
      user.setModelEntitlement(null);
      expect(user.getModelEntitlement()).toBeNull();
    });
  });
});
