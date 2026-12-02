import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { makeUserStorage } from "../src/storage-schema/user-storage.js";
import type { UserDurableObject } from "../src/user.js";
import type { AdminSettingActor } from "../src/admin-access.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv { TEST_USER: DurableObjectNamespace<UserDurableObject>; }
}

const actor: AdminSettingActor = {
  admin: "deployment-admin@example.test", sessionId: "entitlement-test", via: "api",
  method: "setUserModelEntitlement",
};

describe("admin entitlement assignment", () => {
  it("refuses non-admins and nonexistent accounts without writing a policy", async () => {
    const stub = env.TEST_USER.getByName(`entitlement-admin-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async user => {
      const policy = { allowedModelIds: [], dailyCallLimit: 0 };
      await expect(user.assignModelEntitlement(policy, { ...actor, admin: "not-an-admin" })).rejects.toThrow();
      await expect(user.assignModelEntitlement(policy, actor)).rejects.toThrow();
      expect(user.getModelEntitlement()).toBeNull();
    });
  });

  it("rejects unavailable models and can recover after a rejected assignment", async () => {
    const stub = env.TEST_USER.getByName(`entitlement-admin-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (user, ctx) => {
      const storage = makeUserStorage(ctx.storage);
      storage.created.put(true);
      storage.profile.put({ type: "user", id: "entitlement-target", name: "Target" });
      await expect(user.assignModelEntitlement({ allowedModelIds: ["missing-model"], dailyCallLimit: 1 }, actor))
          .rejects.toThrow();
      await user.assignModelEntitlement({ allowedModelIds: [], dailyCallLimit: 0 }, actor);
      expect(user.getModelEntitlement())
          .toEqual({ allowedModelIds: [], dailyCallLimit: 0, spendLimitUsd: null });
    });
  });
  it("filters model lists and lets an admin grant hidden models or restore the full list", async () => {
    const stub = env.TEST_USER.getByName(`entitlement-picker-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (user, ctx) => {
      const storage = makeUserStorage(ctx.storage);
      storage.created.put(true);
      storage.profile.put({ type: "user", id: "picker-target", name: "Target" });
      for (const id of ["allowed", "other"]) {
        storage.aiModels.put({
          profile: { type: "agent", id, name: id },
          config: { provider: "openai", model: id, apiUrl: "https://example.test/v1", apiToken: "test" },
        });
      }
      const available = await user.listModels();
      expect(available.map(model => model.id).toSorted()).toEqual(["allowed", "other"]);
      await user.assignModelEntitlement({ allowedModelIds: [], dailyCallLimit: 0 }, actor);
      expect(await user.listModels()).toEqual([]);
      await user.assignModelEntitlement({ allowedModelIds: ["allowed"], dailyCallLimit: 10 }, actor);
      expect((await user.listModels()).map(model => model.id)).toEqual(["allowed"]);
      await user.assignModelEntitlement(null, actor);
      expect(await user.listModels()).toEqual(available);
    });
  });

});
