import {describe, expect, it} from "vitest";
import {ambientGatekeeperMode, defaultAmbientGatekeeperMode, shouldAutoProvisionAccount} from "../src/provisioning-policy.js";
import type {AdminConfig} from "../src/storage-schema/admin-settings-storage.js";

const config = (ambientGatekeeperModes: AdminConfig["ambientGatekeeperModes"] = {}): AdminConfig => ({
  ...({} as AdminConfig), ambientGatekeeperModes,
});

describe("ambient gatekeeper provisioning defaults", () => {
  it("exposes Agent Runtime by default while leaving other ambient connectors optional", () => {
    expect(defaultAmbientGatekeeperMode("agentshell")).toBe("enabled");
    expect(ambientGatekeeperMode(config(), "AGENTSHELL")).toBe("enabled");
    expect(shouldAutoProvisionAccount(config(), "agentshell")).toBe(true);
    expect(ambientGatekeeperMode(config(), "context")).toBe("optional");
    expect(shouldAutoProvisionAccount(config(), "context")).toBe(false);
  });

  it("honors an explicit admin override, including restoring optional mode", () => {
    expect(ambientGatekeeperMode(config({agentshell: "disabled"}), "agentshell")).toBe("disabled");
    expect(ambientGatekeeperMode(config({agentshell: "optional"}), "agentshell")).toBe("optional");
    expect(shouldAutoProvisionAccount(config({agentshell: "optional"}), "agentshell")).toBe(false);
  });
});
