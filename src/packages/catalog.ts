import {
  DefaultPackageManager,
  getAgentDir,
  type ProgressEvent,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { type InstalledPackage, type Scope } from "../types/index.ts";
import {
  normalizePackageIdentity,
  packageSourceString,
  parsePackageNameAndVersion,
} from "../utils/package-source.ts";
import { getProjectConfigDir } from "../utils/pi-paths.ts";
import { throwIfSettingsErrors } from "../utils/settings-errors.ts";
import { getScopedPackages, isDisabledPackageEntry } from "./package-settings.ts";

type PiScope = "user" | "project";
type ConfiguredPackage = ReturnType<DefaultPackageManager["listConfiguredPackages"]>[number];
type PiPackageUpdate = Awaited<
  ReturnType<DefaultPackageManager["checkForAvailableUpdates"]>
>[number];

export interface AvailablePackageUpdate {
  source: string;
  displayName: string;
  type: "npm" | "git";
  scope: Scope;
}

export interface PackageCatalog {
  listInstalledPackages(options?: { dedupe?: boolean }): Promise<InstalledPackage[]>;
  checkForAvailableUpdates(): Promise<AvailablePackageUpdate[]>;
  install(source: string, scope: Scope, onProgress?: (event: ProgressEvent) => void): Promise<void>;
  remove(source: string, scope: Scope, onProgress?: (event: ProgressEvent) => void): Promise<void>;
  /**
   * Run pi's update for one source (or every package). Resolves true when an
   * installed package changed or was (re)installed, false when nothing did.
   */
  update(source?: string, onProgress?: (event: ProgressEvent) => void): Promise<boolean>;
}

export interface PackageCatalogOptions {
  /** Keep package-manager subprocess output out of Pi's interactive TUI. */
  suppressOutput?: boolean;
}

type PackageCatalogFactory = (
  cwd: string,
  projectTrusted?: boolean,
  options?: PackageCatalogOptions
) => PackageCatalog;

let packageCatalogFactory: PackageCatalogFactory = createDefaultPackageCatalog;

function toScope(scope: PiScope): Scope {
  return scope === "project" ? "project" : "global";
}

function createPackageRecord(
  { source, scope, installedPath }: ConfiguredPackage,
  disabled: boolean
): InstalledPackage {
  const { name, version } = parsePackageNameAndVersion(source);

  return {
    source,
    name,
    scope: toScope(scope),
    ...(version ? { version } : {}),
    ...(installedPath ? { resolvedPath: installedPath } : {}),
    ...(disabled ? { disabled: true } : {}),
  };
}

/** Settings entries carry the disable snapshot; pi's configured list does not. */
function isConfiguredPackageDisabled(
  settingsManager: SettingsManager,
  { source, scope }: ConfiguredPackage
): boolean {
  return getScopedPackages(settingsManager, toScope(scope)).some(
    (entry) => packageSourceString(entry) === source && isDisabledPackageEntry(entry)
  );
}

function dedupeInstalledPackages(packages: InstalledPackage[], cwd: string): InstalledPackage[] {
  const byIdentity = new Map<string, InstalledPackage>();

  for (const pkg of packages) {
    const baseCwd = pkg.scope === "project" ? getProjectConfigDir(cwd) : getAgentDir();
    const identity = normalizePackageIdentity(pkg.source, {
      ...(pkg.resolvedPath ? { resolvedPath: pkg.resolvedPath } : {}),
      cwd: baseCwd,
    });

    if (!byIdentity.has(identity)) {
      byIdentity.set(identity, pkg);
    }
  }

  return [...byIdentity.values()];
}

function setProgressCallback(
  packageManager: DefaultPackageManager,
  onProgress?: (event: ProgressEvent) => void
): void {
  packageManager.setProgressCallback(onProgress);
}

function createDefaultPackageCatalog(
  cwd: string,
  projectTrusted = false,
  options: PackageCatalogOptions = {}
): PackageCatalog {
  const agentDir = getAgentDir();
  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
  const packageManager = new DefaultPackageManager({
    cwd,
    agentDir,
    settingsManager,
    commandOutput: options.suppressOutput ? "capture" : "inherit",
  });

  return {
    listInstalledPackages(options) {
      // pi lists global entries first; project entries go first here so that
      // dedupe keeps the project copy, the one pi actually loads.
      const configured = packageManager.listConfiguredPackages();
      const installed = [
        ...configured.filter((pkg) => pkg.scope === "project"),
        ...configured.filter((pkg) => pkg.scope === "user"),
      ].map((pkg) => createPackageRecord(pkg, isConfiguredPackageDisabled(settingsManager, pkg)));
      return Promise.resolve(
        options?.dedupe === false ? installed : dedupeInstalledPackages(installed, cwd)
      );
    },

    async checkForAvailableUpdates() {
      const updates = await packageManager.checkForAvailableUpdates();
      return updates.map((update: PiPackageUpdate) => ({
        source: update.source,
        displayName: update.displayName,
        type: update.type,
        scope: toScope(update.scope),
      }));
    },

    async install(source, scope, onProgress) {
      setProgressCallback(packageManager, onProgress);

      try {
        throwIfSettingsErrors(settingsManager, "Package installation");
        await packageManager.installAndPersist(source, { local: scope === "project" });
        await settingsManager.flush();
        throwIfSettingsErrors(settingsManager, "Package installation");
      } finally {
        setProgressCallback(packageManager, undefined);
      }
    },

    async remove(source, scope, onProgress) {
      setProgressCallback(packageManager, onProgress);

      try {
        throwIfSettingsErrors(settingsManager, "Package removal");
        // Settings may already have been persisted by a reviewed profile
        // application. The package manager removal remains authoritative; a
        // missing settings entry (removeAndPersist resolving false) is not a
        // reason to report a false mutation failure or undo a completed
        // physical removal.
        await packageManager.removeAndPersist(source, { local: scope === "project" });
        await settingsManager.flush();
        throwIfSettingsErrors(settingsManager, "Package removal");
      } finally {
        setProgressCallback(packageManager, undefined);
      }
    },

    async update(source, onProgress) {
      // pi reports each package whose version or commit changed, including a
      // reinstalled missing package, as one "result" event.
      let changed = false;
      setProgressCallback(packageManager, (event) => {
        if (event.type === "result") changed = true;
        onProgress?.(event);
      });

      try {
        await packageManager.update(source);
        return changed;
      } finally {
        setProgressCallback(packageManager, undefined);
      }
    },
  };
}

export function getPackageCatalog(
  cwd: string,
  projectTrusted = false,
  options?: PackageCatalogOptions
): PackageCatalog {
  return packageCatalogFactory(cwd, projectTrusted, options);
}

export function setPackageCatalogFactory(factory?: PackageCatalogFactory): void {
  packageCatalogFactory = factory ?? createDefaultPackageCatalog;
}
