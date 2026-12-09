import {
  DEFAULT_UI_FEATURE_FLAGS,
  DEV_UI_FEATURE_FLAGS,
  UI_FEATURE_FLAGS,
  type UiFeatureFlagName,
  type UiFeatureFlags,
} from "@gadgets/workshop-shared/feature-flags";
import { createWorkshopLogger } from "./observability";

/** Whether WORKSHOP_PREPROCESS_LOG posts the chat's display-only "preprocessLog" rows (see
 * OverseerImpl.postPreprocessLog): "on" posts them anywhere, "off" nowhere, and unset or blank
 * follows WORKSHOP_ENVIRONMENT ("development" or "test" — a local instance — posts them, a
 * deployment does not). Any other value is off. A diagnostic surface, not a security bound, so
 * unlike adminWorkspaceWritesEnabled() it logs nothing when misconfigured: the rows are noise
 * worth turning off, never worth an error. */
export function preprocessLogEnabled(env: Cloudflare.Env): boolean {
  let raw = env.WORKSHOP_PREPROCESS_LOG;
  let value = typeof raw === "string" ? raw.trim().toLowerCase() : undefined;
  if (value === "on") return true;
  if (value !== undefined && value !== "") return false;
  return env.WORKSHOP_ENVIRONMENT === "development" || env.WORKSHOP_ENVIRONMENT === "test";
}

const logger = createWorkshopLogger("workshop.feature-flags");

type FeatureFlagEnv = {
  DEV?: boolean;
  FLAGS?: Pick<Flagship, "getBooleanValue">;
};

type UiFeatureFlagEntry = [UiFeatureFlagName, boolean];

export async function resolveUiFeatureFlags(
    env: FeatureFlagEnv,
    userId: string,
): Promise<UiFeatureFlags> {
  if (env.DEV) {
    return { ...DEV_UI_FEATURE_FLAGS };
  }

  const flags = env.FLAGS;
  if (!flags) {
    logger.warn("Flagship binding missing; using default values", {
      event: "feature-flags.binding.missing",
      operation: "feature-flags.resolve",
    });
    return { ...DEFAULT_UI_FEATURE_FLAGS };
  }

  const values: UiFeatureFlagEntry[] = await Promise.all(
    UI_FEATURE_FLAGS.map(async (flag): Promise<UiFeatureFlagEntry> => {
      try {
        return [flag.key, await flags.getBooleanValue(flag.key, flag.default, { userId })];
      } catch (error) {
        logger.warn("feature flag evaluation failed", {
          event: "feature-flags.evaluate.failed",
          operation: "feature-flags.evaluate",
          error,
        });
        return [flag.key, flag.default];
      }
    }),
  );

  return Object.fromEntries(values) as UiFeatureFlags;
}
