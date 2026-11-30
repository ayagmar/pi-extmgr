import { type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { clearSearchCache } from "../packages/discovery.ts";
import { clearRemotePackageInfoCache } from "../ui/discover/metadata.ts";
import { clearCache } from "../utils/cache.ts";
import { logCacheClear } from "../utils/history.ts";
import { notify } from "../utils/notify.ts";
import { updateExtmgrStatus } from "../utils/status.ts";

export async function clearMetadataCacheCommand(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI
): Promise<void> {
  try {
    await clearCache();
    clearSearchCache();
    clearRemotePackageInfoCache();
    logCacheClear(pi, true);
    notify(ctx, "Metadata and in-memory extmgr caches cleared.", "info");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logCacheClear(pi, false, message);
    notify(ctx, `Failed to clear metadata cache: ${message}`, "error");
  }

  void updateExtmgrStatus(ctx, pi);
}
