import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { worktreesDirOf } from "@shared/work";
import {
  isAbsoluteStorageRoot,
  normalizeStorageRoot,
  workStorageRootSchema,
} from "@shared/workStorageRoot";
import { z } from "zod";
import { hostPlatform } from "../platform";

/**
 * Modular work-computer project storage root (docs/helper/project-storage-folder.md;
 * upstream #2272).
 *
 * Lets a work computer place `repos/`, `worktrees/`, `worktree-pool/`,
 * `worktree-seeds/`, and `worktree-trash/` under a configured folder (including
 * an external volume such as `/Volumes/ExternalNVME/infinitary`), while keeping
 * `home.json`, `accounts/`, `forges/`, locks, `tasks/`, and all other local
 * state inside `userData/work/`.
 *
 * Fail-closed mount guard:
 * - Config (`storage-root.json`) is ALWAYS stored in local `dataDir` (`userData/work/`)
 *   so an unmounted volume never hides the fact that a custom root is configured.
 * - A corrupt or unreadable `storage-root.json` fails closed (refuses task starts
 *   and skips `git worktree prune`) until a valid reload or an explicit `set()`.
 * - Any `..` traversal segment is rejected.
 * - Whenever a configured root is absent — or on POSIX volume mounts (`/Volumes/<name>`,
 *   `/mnt/<name>`, `/media/<user>/<name>`, `/run/media/<user>/<name>`) the mount point
 *   is missing, shares `st_dev` with its parent directory (a stale local folder on
 *   the boot disk), or the resolved folder / nearest existing parent before create
 *   does not share `st_dev` with the named volume (e.g. a symlink escaping to another
 *   disk) — `checkMount()` returns `{ mounted: false }` and `assertMounted()` throws
 *   `WorkStorageUnmountedError`.
 * - New task starts refuse fail-closed, and `git worktree prune` / cleanup are skipped
 *   so unmounted external drives never lose git worktree links.
 */

export const STORAGE_ROOT_FILE = "storage-root.json";

const storageRootFileSchema = z.strictObject({
  version: z.literal(1),
  root: workStorageRootSchema,
});

/** Local vs external project storage paths for a work computer. */
export type WorkStorageLayout = {
  /** Local `userData/work/` folder: always holds `home.json`, `accounts/`, `forges/`, locks, `tasks/`. */
  readonly dataDir: string;
  /** Configured project storage folder, or `null` when using the default `dataDir`. */
  readonly configuredRoot: string | null;
  /** Active base folder for project copies (`configuredRoot ?? dataDir`). */
  readonly storageRoot: string;
  readonly reposDir: string;
  readonly worktreesDir: string;
  readonly worktreePoolDir: string;
  readonly worktreeSeedsDir: string;
  readonly worktreeTrashDir: string;
};

export type MountCheckResult =
  | { readonly mounted: true; readonly root: string }
  | { readonly mounted: false; readonly root: string; readonly reason: string };

/** Minimal async filesystem probe so tests can deterministically simulate volume mounts and device ids. */
export type MountProbe = {
  stat: (path: string) => Promise<{ isDirectory(): boolean; dev: number }>;
  mkdir?: (path: string, options: { recursive: boolean; mode?: number }) => Promise<unknown>;
};

/** Thrown when a work computer's configured project storage volume/folder is absent or unreadable. */
export class WorkStorageUnmountedError extends Error {
  readonly code = "WORK_STORAGE_UNMOUNTED" as const;

  constructor(
    readonly root: string,
    readonly reason: string,
  ) {
    // i18n-exempt: internal work-computer refusal sent over preparation-failed
    super(
      `The project storage folder "${root}" is not available (${reason}). Connect the drive or change the folder in Settings -> Devices before starting work here.`,
    );
    this.name = "WorkStorageUnmountedError";
  }
}

/**
 * Extracts the external volume mount point for known OS mount prefixes:
 * - macOS (`darwin`): `/Volumes/<volume>` (case-insensitive on darwin)
 * - Linux/POSIX: `/mnt/<volume>`, `/media/<user>/<volume>`, `/run/media/<user>/<volume>`
 * Collapses repeated slashes and `.` segments first (after callers reject `..` on
 * the raw path). Returns `null` for paths outside those volume prefixes.
 */
export function volumeMountPointOf(
  targetPath: string,
  platform: NodeJS.Platform = hostPlatform(),
): string | null {
  const normalized = normalizeStorageRoot(targetPath);
  const macPattern =
    platform === "darwin" ? /^(\/Volumes\/[^/]+)(?:\/|$)/i : /^(\/Volumes\/[^/]+)(?:\/|$)/;
  const macMatch = macPattern.exec(normalized);
  if (macMatch?.[1]) return macMatch[1];
  const mntMatch = /^(\/mnt\/[^/]+)(?:\/|$)/.exec(normalized);
  if (mntMatch?.[1]) return mntMatch[1];
  const mediaMatch = /^(\/(?:run\/)?media\/[^/]+\/[^/]+)(?:\/|$)/.exec(normalized);
  if (mediaMatch?.[1]) return mediaMatch[1];
  return null;
}

/** Computes the directory layout for a work computer given local `dataDir` and optional `configuredRoot`. */
export function workStorageLayout(
  dataDir: string,
  configuredRoot: string | null,
): WorkStorageLayout {
  const root = configuredRoot ? normalizeStorageRoot(configuredRoot) : null;
  const base = root ?? dataDir;
  return {
    dataDir,
    configuredRoot: root,
    storageRoot: base,
    reposDir: join(base, "repos"),
    worktreesDir: root ? join(base, "worktrees") : worktreesDirOf(dataDir),
    worktreePoolDir: join(base, "worktree-pool"),
    worktreeSeedsDir: join(base, "worktree-seeds"),
    worktreeTrashDir: join(base, "worktree-trash"),
  };
}

/** Reads the persisted `storage-root.json` from local `dataDir`; returns `null` when absent or default. */
export async function readWorkStorageRoot(dataDir: string): Promise<string | null> {
  const file = join(dataDir, STORAGE_ROOT_FILE);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (caught) {
    if ((caught as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw caught;
  }
  const parsed = storageRootFileSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    // i18n-exempt: internal config parse error in work-computer log
    throw new Error(`Invalid ${STORAGE_ROOT_FILE}: ${parsed.error.message}`);
  }
  return parsed.data.root;
}

/** Atomically writes or clears `storage-root.json` inside local `dataDir` (0600). */
export async function writeWorkStorageRoot(
  dataDir: string,
  root: string | null,
): Promise<string | null> {
  const file = join(dataDir, STORAGE_ROOT_FILE);
  if (root === null) {
    await rm(file, { force: true });
    return null;
  }
  const validated = normalizeStorageRoot(workStorageRootSchema.parse(root.trim()));
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify({ version: 1, root: validated }, null, 2)}\n`, {
    mode: 0o600,
  });
  await rename(tmp, file);
  return validated;
}

const DEFAULT_PROBE: MountProbe = {
  stat: (p) => stat(p),
  mkdir: (p, opts) => mkdir(p, opts),
};

/**
 * Walks up from `target` to its nearest existing ancestor (stopping at `stopAt`
 * or filesystem root) and returns its stat, or null if none can be stated.
 */
async function nearestExistingStat(
  target: string,
  stopAt: string,
  probe: MountProbe,
): Promise<{ path: string; stat: { isDirectory(): boolean; dev: number } } | null> {
  let cursor = target;
  for (;;) {
    try {
      const info = await probe.stat(cursor);
      return { path: cursor, stat: info };
    } catch {
      if (cursor === stopAt || dirname(cursor) === cursor) return null;
      cursor = dirname(cursor);
    }
  }
}

/**
 * Checks whether a configured project storage root is mounted and accessible.
 *
 * Fail-closed rules:
 * 1. `configuredRoot === null` (default `userData/work/`): always mounted.
 * 2. Any relative path or `..` traversal segment fails closed.
 * 3. Under a known external volume prefix (`/Volumes/<vol>`, `/mnt/<vol>`,
 *    `/media/<user>/<vol>`, `/run/media/<user>/<vol>`):
 *    - The volume mount point MUST exist, be a directory, AND have a different
 *      `st_dev` than its parent directory (so an empty stale local folder left
 *      under `/Volumes` on the boot disk is refused).
 *    - Before creating a missing subfolder inside the volume, its nearest
 *      existing ancestor MUST be a directory on the same `st_dev` as the volume
 *      (so a symlink inside the volume pointing onto the boot disk cannot be
 *      traversed to create folders on the boot disk).
 *    - The resolved `configuredRoot` itself MUST also share `st_dev` with the
 *      named volume (so a symlink at `configuredRoot` pointing onto another disk
 *      fails closed).
 * 4. For any configured root (external volume or custom mount point):
 *    - `configuredRoot` itself MUST exist and be a directory (symlinks followed
 *      via `stat`, so a dangling symlink fails closed).
 *    - A missing custom root outside a verified volume is NEVER auto-created.
 */
export async function checkWorkStorageMount(
  dataDir: string,
  configuredRoot: string | null,
  options: {
    probe?: MountProbe;
    createSubdirIfVolumeMounted?: boolean;
    platform?: NodeJS.Platform;
  } = {},
): Promise<MountCheckResult> {
  if (configuredRoot === null) {
    return { mounted: true, root: dataDir };
  }
  const probe = options.probe ?? DEFAULT_PROBE;
  const rawTrimmed = configuredRoot.trim();
  if (!isAbsolute(rawTrimmed) || !isAbsoluteStorageRoot(rawTrimmed)) {
    // i18n-exempt: internal mount diagnostic reason
    return {
      mounted: false,
      root: rawTrimmed,
      reason: "storage root is not a valid absolute path",
    };
  }
  const root = normalizeStorageRoot(rawTrimmed);

  const mountPoint = volumeMountPointOf(root, options.platform);
  let volumeDev: number | null = null;
  if (mountPoint) {
    let mountStat: { isDirectory(): boolean; dev: number };
    let parentStat: { isDirectory(): boolean; dev: number };
    try {
      mountStat = await probe.stat(mountPoint);
    } catch {
      // i18n-exempt: internal mount diagnostic reason
      return { mounted: false, root, reason: `volume "${mountPoint}" is not mounted` };
    }
    if (!mountStat.isDirectory()) {
      // i18n-exempt: internal mount diagnostic reason
      return { mounted: false, root, reason: `volume "${mountPoint}" is not a directory` };
    }
    try {
      parentStat = await probe.stat(dirname(mountPoint));
    } catch {
      // i18n-exempt: internal mount diagnostic reason
      return {
        mounted: false,
        root,
        reason: `mount parent "${dirname(mountPoint)}" is not accessible`,
      };
    }
    if (mountStat.dev === parentStat.dev) {
      // i18n-exempt: internal mount diagnostic reason
      return {
        mounted: false,
        root,
        reason: `volume "${mountPoint}" is not mounted (same device as "${dirname(mountPoint)}")`,
      };
    }
    volumeDev = mountStat.dev;

    if (options.createSubdirIfVolumeMounted && root !== mountPoint) {
      const nearest = await nearestExistingStat(root, mountPoint, probe);
      if (!nearest?.stat.isDirectory() || nearest.stat.dev !== volumeDev) {
        // i18n-exempt: internal mount diagnostic reason
        return {
          mounted: false,
          root,
          reason: `folder "${root}" leaves volume "${mountPoint}"`,
        };
      }
      if (nearest.path !== root) {
        try {
          await (probe.mkdir ?? mkdir)(root, { recursive: true, mode: 0o700 });
        } catch {
          // i18n-exempt: internal mount diagnostic reason
          return {
            mounted: false,
            root,
            reason: `could not create folder "${root}" on mounted volume`,
          };
        }
      }
    }
  }

  let rootStat: { isDirectory(): boolean; dev: number };
  try {
    rootStat = await probe.stat(root);
  } catch {
    // i18n-exempt: internal mount diagnostic reason
    return { mounted: false, root, reason: `folder "${root}" does not exist or is unreachable` };
  }
  if (!rootStat.isDirectory()) {
    // i18n-exempt: internal mount diagnostic reason
    return { mounted: false, root, reason: `"${root}" is not a directory` };
  }
  if (volumeDev !== null && rootStat.dev !== volumeDev) {
    // i18n-exempt: internal mount diagnostic reason
    return {
      mounted: false,
      root,
      reason: `folder "${root}" resolves to a different device than volume "${mountPoint}"`,
    };
  }
  return { mounted: true, root };
}

/**
 * Single owner of a work computer's project storage root configuration, layout,
 * and fail-closed mount guard. All filesystem operations are asynchronous so
 * no main-thread sync I/O is added.
 */
export class WorkStorageRoot {
  private configured: string | null;
  private configError: string | null = null;
  private mountedCache: boolean;
  private readonly knownWorktreesDirs = new Set<string>();
  private readonly listeners = new Set<(layout: WorkStorageLayout) => void>();
  private readonly probe: MountProbe;
  private readonly initialLoad: Promise<void>;

  constructor(
    readonly dataDir: string,
    options: {
      /** Initial root override (used in tests); when omitted, loads `storage-root.json` asynchronously. */
      initialRoot?: string | null;
      probe?: MountProbe;
    } = {},
  ) {
    this.probe = options.probe ?? DEFAULT_PROBE;
    this.knownWorktreesDirs.add(resolve(worktreesDirOf(dataDir)));
    if (options.initialRoot !== undefined) {
      this.configured =
        options.initialRoot === null
          ? null
          : normalizeStorageRoot(workStorageRootSchema.parse(options.initialRoot.trim()));
      this.mountedCache = this.configured === null;
      this.knownWorktreesDirs.add(resolve(this.layout().worktreesDir));
      this.initialLoad = this.configured === null ? Promise.resolve() : this.refreshMount();
    } else {
      this.configured = null;
      // Fail closed until initial load confirms whether storage-root.json is absent/valid.
      this.mountedCache = false;
      this.initialLoad = this.reload();
    }
  }

  /** Subscribes to layout changes from `reload()` or `set()`. */
  subscribe(listener: (layout: WorkStorageLayout) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    const current = this.layout();
    for (const listener of this.listeners) listener(current);
  }

  /** Loads `storage-root.json` from local `dataDir` and refreshes the mount cache. */
  async reload(): Promise<void> {
    try {
      const prev = this.configured;
      this.configured = await readWorkStorageRoot(this.dataDir);
      this.configError = null;
      this.knownWorktreesDirs.add(resolve(this.layout().worktreesDir));
      await this.refreshMount();
      if (this.configured !== prev) this.notify();
    } catch (caught) {
      // Fail closed if storage-root.json cannot be read or parsed; never fall back to boot disk.
      // i18n-exempt: internal config read error held for mount diagnostics
      this.configError =
        caught instanceof Error ? caught.message : "storage-root.json could not be read";
      this.mountedCache = false;
    }
  }

  private async refreshMount(): Promise<void> {
    if (this.configError !== null) {
      this.mountedCache = false;
      return;
    }
    const check = await checkWorkStorageMount(this.dataDir, this.configured, {
      probe: this.probe,
    });
    this.mountedCache = check.mounted;
  }

  /** Resolves once initial persisted config and mount state have been read. */
  ready(): Promise<void> {
    return this.initialLoad;
  }

  /** Configured root, or `null` when using local `dataDir`. */
  get configuredRoot(): string | null {
    return this.configured;
  }

  /** Current directory layout. */
  layout(): WorkStorageLayout {
    return workStorageLayout(this.dataDir, this.configured);
  }

  /** Every `worktrees/` directory this instance has used (default + configured + prior switched roots). */
  allWorktreesDirs(): readonly string[] {
    return [...this.knownWorktreesDirs];
  }

  /** Last observed mount state for synchronous callers (fail-closed `false` when corrupt or unverified). */
  isMountedSync(): boolean {
    if (this.configError !== null) return false;
    return this.mountedCache;
  }

  /** Checks mount state fail-closed asynchronously. */
  async checkMount(
    options: { createSubdirIfVolumeMounted?: boolean } = {},
  ): Promise<MountCheckResult> {
    await this.initialLoad;
    if (this.configError !== null) {
      this.mountedCache = false;
      return {
        mounted: false,
        root: join(this.dataDir, STORAGE_ROOT_FILE),
        reason: this.configError,
      };
    }
    const result = await checkWorkStorageMount(this.dataDir, this.configured, {
      probe: this.probe,
      ...options,
    });
    this.mountedCache = result.mounted;
    return result;
  }

  /** True only when default root is active (with valid config) or configured external root is mounted. */
  async isMounted(): Promise<boolean> {
    return (await this.checkMount()).mounted;
  }

  /** Throws `WorkStorageUnmountedError` if config is corrupt or a configured root is absent/unmounted. */
  async assertMounted(
    options: { createSubdirIfVolumeMounted?: boolean } = {},
  ): Promise<WorkStorageLayout> {
    const check = await this.checkMount(options);
    if (!check.mounted) {
      throw new WorkStorageUnmountedError(check.root, check.reason);
    }
    return this.layout();
  }

  /**
   * Switches the configured storage root and persists `storage-root.json` in
   * local `dataDir`. Clears any prior corrupt-config hold on success.
   */
  async set(root: string | null): Promise<{ layout: WorkStorageLayout; mount: MountCheckResult }> {
    await this.initialLoad;
    const next = await writeWorkStorageRoot(this.dataDir, root);
    this.configured = next;
    this.configError = null;
    const layout = this.layout();
    this.knownWorktreesDirs.add(resolve(layout.worktreesDir));
    const mount = await checkWorkStorageMount(this.dataDir, this.configured, {
      probe: this.probe,
      createSubdirIfVolumeMounted: true,
    });
    this.mountedCache = mount.mounted;
    this.notify();
    return { layout, mount };
  }
}
