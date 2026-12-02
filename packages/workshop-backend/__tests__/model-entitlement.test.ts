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

// A stored model and matching request config, as consumeModelRequest() compares them.
const MODEL_CONFIG = {
  provider: "openai", model: "approved-model", apiUrl: "https://proxy.example/v1", apiToken: "sk-test",
};
const storedModel = (id: string) => ({
  profile: { type: "agent" as const, id, name: id },
  config: MODEL_CONFIG,
});
type EntitledUser = UserDurableObject & {
  storage: { modelEntitlement: { put(v: unknown): void; get(): unknown };
             entitlementUsage: { put(v: unknown): void; get(): unknown };
             aiModels: { put(v: unknown): void } };
};
const inEntitled = <T,>(stub: DurableObjectStub<UserDurableObject>,
    f: (user: EntitledUser) => Promise<T>) =>
    runInDurableObject(stub, f as (user: UserDurableObject) => Promise<T>);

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

  // A sparse array, as a runtime caller could produce by deleting an entry: iteration must
  // reject its hole. (Written with delete rather than `new Array(1)`, which trips no-new-array.)
  const sparse: string[] = ["model"];
  delete sparse[0];

  it.each([
    undefined, "model", [""], [" "], [" model"], ["model "], ["model\nname"],
    ["model\u0000name"], ["model\u007fname"], [4], ["same", "same"],
    ["x".repeat(201)], Array.from({ length: 501 }, (_, i) => `model-${i}`),
    sparse,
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

describe("per-user model quota consumption", () => {
  it("counts allowed calls and refuses the rest until UTC midnight", async () => {
    const stub = env.TEST_USER.getByName(`entitlement-quota-${crypto.randomUUID()}`);
    await inEntitled(stub, async user => {
      user.storage.aiModels.put(storedModel("approved-model"));
      user.storage.modelEntitlement.put({ allowedModelIds: ["approved-model"], dailyCallLimit: 2 });
      await user.consumeModelRequest(MODEL_CONFIG, "approved-model");
      await user.consumeModelRequest(MODEL_CONFIG, "approved-model");
      await expect(user.consumeModelRequest(MODEL_CONFIG, "approved-model"))
          .rejects.toThrow(/Daily model call limit reached/);
      expect(user.getModelEntitlementUsage()).toMatchObject({ used: 2, limit: 2, remaining: 0 });
    });
  });

  it("refuses models outside the allowlist and configs that no longer match", async () => {
    const stub = env.TEST_USER.getByName(`entitlement-quota-${crypto.randomUUID()}`);
    await inEntitled(stub, async user => {
      user.storage.aiModels.put(storedModel("approved-model"));
      user.storage.modelEntitlement.put({ allowedModelIds: ["approved-model"], dailyCallLimit: 5 });
      await expect(user.consumeModelRequest(MODEL_CONFIG, "other-model"))
          .rejects.toThrow("This model is not enabled for your account.");
      await expect(user.consumeModelRequest(
          { ...MODEL_CONFIG, apiUrl: "https://elsewhere.example/v1" }, "approved-model"))
          .rejects.toThrow("This model is not enabled for your account.");
    });
  });

  it("leaves legacy accounts unenforced and resets a stale day", async () => {
    const stub = env.TEST_USER.getByName(`entitlement-quota-${crypto.randomUUID()}`);
    await inEntitled(stub, async user => {
      user.storage.modelEntitlement.put(null);
      await user.consumeModelRequest(MODEL_CONFIG, "any-model");
      expect(user.getModelEntitlementUsage().limit).toBeNull();

      user.storage.aiModels.put(storedModel("approved-model"));
      user.storage.modelEntitlement.put({ allowedModelIds: ["approved-model"], dailyCallLimit: 1 });
      user.storage.entitlementUsage.put({ day: "2000-01-01", count: 9 });
      await user.consumeModelRequest(MODEL_CONFIG, "approved-model");
      expect(user.getModelEntitlementUsage().used).toBe(1);
    });
  });
});

describe("new-account model entitlement defaults", () => {
  it("denies new non-admin accounts and leaves deployment admins unrestricted", async () => {
    const person = env.TEST_USER.getByName(`entitlement-person-${crypto.randomUUID()}`);
    await runInDurableObject(person, async user => {
      await user.createAccount("person@example.test", "Person", new Uint8Array([1, 2, 3]));
      expect(user.getModelEntitlement()).toEqual({ allowedModelIds: [], dailyCallLimit: 0 });
    });
    const admin = env.TEST_USER.getByName(`entitlement-admin-${crypto.randomUUID()}`);
    await runInDurableObject(admin, async user => {
      await user.createAccount("deployment-admin@example.test", "Admin", new Uint8Array([1, 2, 3]));
      expect(user.getModelEntitlement()).toBeNull();
    });
  });

  it("denies a first Access sign-in of a non-admin, not an admin's", async () => {
    const person = env.TEST_USER.getByName(`entitlement-access-${crypto.randomUUID()}`);
    await runInDurableObject(person, async user => {
      await user.authenticateFromCfAccess("person@example.test", true);
      expect(user.getModelEntitlement()).toEqual({ allowedModelIds: [], dailyCallLimit: 0 });
    });
    const admin = env.TEST_USER.getByName(`entitlement-access-admin-${crypto.randomUUID()}`);
    await runInDurableObject(admin, async user => {
      await user.authenticateFromCfAccess("deployment-admin@example.test", true);
      expect(user.getModelEntitlement()).toBeNull();
    });
  });
});
