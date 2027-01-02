import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isAbsoluteStorageRoot, workStorageRootSchema } from "@shared/workStorageRoot";
import { afterEach, describe, expect, it } from "vitest";
import { isPruneBlocked } from "../workspace/awayCopies";
import { git } from "../workspace/git";
import { cleanUp } from "./cleanUp";
import { WorkingCopies } from "./workingCopies";
import {
  checkWorkStorageMount,
  type MountProbe,
  readWorkStorageRoot,
  STORAGE_ROOT_FILE,
  volumeMountPointOf,
  WorkStorageRoot,
  WorkStorageUnmountedError,
  workStorageLayout,
} from "./workStorageRoot";

/**
 * Bounded checks over work-computer project storage roots (upstream #2272;
 * docs/helper/project-storage-folder.md):
 *
 * Rule 1 (Storage partition): Across default and configured roots, `repos/`,
 * `worktrees/`, `worktree-pool/`, `worktree-seeds/`, and `worktree-trash/`
 * resolve under the configured root while `home.json`, `accounts/`, `forges/`,
 * and `running.lock` remain in local `userData/work/`.
 *
 * Rule 2 (Fail-closed mount guard & prune safety): Across all mount states
 * (mounted, absent folder, missing volume mount point, stale local directory
 * under `/Volumes/<vol>` with same `st_dev` as `/Volumes`, dangling symlink),
 * an unmounted configured root refuses new task starts, skips `git worktree
 * prune` and cleanup, and preserves real git worktree links when remounted.
 *
 * Rule 3 (Switched roots integrity): Across all root transitions (`default`,
 * `rootA`, `rootB`, back to `default`), new tasks prepare under the active root
 * while prior roots' real git worktrees remain intact and unpruned.
 */

const temps: string[] = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function makeOriginRepo(dir: string): string {
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  mkdirSync(origin, { recursive: true });
  mkdirSync(seed, { recursive: true });
  execFileSync("git", ["init", "--bare", "-b", "main", origin], { stdio: "pipe" });
  execFileSync("git", ["init", "-b", "main", seed], { stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: seed, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: seed, stdio: "pipe" });
  writeFileSync(join(seed, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: seed, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: seed, stdio: "pipe" });
  execFileSync("git", ["remote", "add", "origin", origin], { cwd: seed, stdio: "pipe" });
  execFileSync("git", ["push", "-u", "origin", "main"], { cwd: seed, stdio: "pipe" });
  return origin;
}

function seedLocalWorkState(dataDir: string): void {
  mkdirSync(join(dataDir, "accounts"), { recursive: true });
  mkdirSync(join(dataDir, "forges"), { recursive: true });
  writeFileSync(join(dataDir, "home.json"), JSON.stringify({ home: "local" }));
  writeFileSync(join(dataDir, "accounts", "registry.json"), JSON.stringify({ accounts: [] }));
  writeFileSync(join(dataDir, "forges", "health.log"), "ok\n");
  writeFileSync(join(dataDir, "running.lock"), "12345\n");
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("workStorageRoot bounded checks", () => {
  it("Rule 1: partitions project storage dirs under configured root while keeping local state in userData/work/", async () => {
    const sandbox = makeTemp("inf-wsr-part-");
    const dataDir = join(sandbox, "userData", "work");
    const externalRoot = join(sandbox, "ExternalNVME", "infinitary-work");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(externalRoot, { recursive: true });
    seedLocalWorkState(dataDir);
    const origin = makeOriginRepo(sandbox);

    const cases: Array<string | null> = [null, externalRoot];
    for (const root of cases) {
      const layout = workStorageLayout(dataDir, root);
      const expectedBase = root ?? dataDir;
      expect(layout.reposDir).toBe(join(expectedBase, "repos"));
      expect(layout.worktreesDir).toBe(join(expectedBase, "worktrees"));
      expect(layout.worktreePoolDir).toBe(join(expectedBase, "worktree-pool"));
      expect(layout.worktreeSeedsDir).toBe(join(expectedBase, "worktree-seeds"));
      expect(layout.worktreeTrashDir).toBe(join(expectedBase, "worktree-trash"));
      expect(layout.dataDir).toBe(dataDir);
    }

    const storage = new WorkStorageRoot(dataDir);
    await storage.set(externalRoot);
    expect(await readWorkStorageRoot(dataDir)).toBe(externalRoot);
    expect(existsSync(join(dataDir, STORAGE_ROOT_FILE))).toBe(true);
    expect(existsSync(join(externalRoot, STORAGE_ROOT_FILE))).toBe(false);

    const copies = new WorkingCopies(dataDir, { storageRoot: storage });
    try {
      const prepared = await copies.prepare("task-alpha", { origin });
      expect(prepared.dir).toBe(join(externalRoot, "worktrees", "task-alpha"));
      expect(existsSync(join(externalRoot, "worktrees", "task-alpha", ".git"))).toBe(true);
      expect(existsSync(join(externalRoot, "repos"))).toBe(true);
      expect(readdirSync(join(externalRoot, "repos")).length).toBe(1);

      expect(existsSync(join(dataDir, "home.json"))).toBe(true);
      expect(existsSync(join(dataDir, "accounts", "registry.json"))).toBe(true);
      expect(existsSync(join(dataDir, "forges", "health.log"))).toBe(true);
      expect(existsSync(join(dataDir, "running.lock"))).toBe(true);
      expect(existsSync(join(dataDir, "repos"))).toBe(false);
      expect(existsSync(join(dataDir, "worktrees"))).toBe(false);
    } finally {
      copies.dispose();
    }
  });

  it("Rule 2a: fail-closed mount probe covers every volume mount state including stale /Volumes boot-disk folder", async () => {
    const dataDir = "/Users/sam/Library/Application Support/infinitary/work";

    expect(volumeMountPointOf("/Volumes/ExternalNVME/infinitary")).toBe("/Volumes/ExternalNVME");
    expect(volumeMountPointOf("/Volumes/ExternalNVME")).toBe("/Volumes/ExternalNVME");
    expect(volumeMountPointOf("/volumes/ExternalNVME/sub", "darwin")).toBe("/volumes/ExternalNVME");
    expect(volumeMountPointOf("/Volumes//ExternalNVME/sub", "darwin")).toBe(
      "/Volumes/ExternalNVME",
    );
    expect(volumeMountPointOf("//Volumes/ExternalNVME/sub", "darwin")).toBe(
      "/Volumes/ExternalNVME",
    );
    expect(volumeMountPointOf("/Volumes/./ExternalNVME/sub", "darwin")).toBe(
      "/Volumes/ExternalNVME",
    );
    expect(volumeMountPointOf("/mnt/nvme/work")).toBe("/mnt/nvme");
    expect(volumeMountPointOf("/media/sam/ssd/work")).toBe("/media/sam/ssd");
    expect(volumeMountPointOf("/run/media/sam/ssd/work")).toBe("/run/media/sam/ssd");
    expect(volumeMountPointOf("/Users/sam/custom-work")).toBeNull();

    // All non-canonical /Volumes spellings still enforce the device check on darwin
    for (const spelling of [
      "/volumes/ExternalNVME/infinitary",
      "/Volumes//ExternalNVME/infinitary",
      "//Volumes/ExternalNVME/infinitary",
      "/Volumes/./ExternalNVME/infinitary",
    ]) {
      // Stale boot-disk folder (same dev) MUST fail closed
      const stale = await checkWorkStorageMount(dataDir, spelling, {
        platform: "darwin",
        probe: { stat: async () => ({ isDirectory: () => true, dev: 1 }) },
      });
      expect(stale.mounted, `stale boot-disk check for ${spelling}`).toBe(false);

      // Genuinely mounted volume (distinct dev) MUST pass
      const mounted = await checkWorkStorageMount(dataDir, spelling, {
        platform: "darwin",
        probe: {
          stat: async (p) => {
            if (p.toLowerCase() === "/volumes") return { isDirectory: () => true, dev: 1 };
            return { isDirectory: () => true, dev: 2 };
          },
        },
      });
      expect(mounted.mounted, `mounted check for ${spelling}`).toBe(true);
    }

    type StateCase = {
      name: string;
      root: string | null;
      probe: MountProbe;
      expectedMounted: boolean;
    };

    const states: StateCase[] = [
      {
        name: "default null root is always mounted",
        root: null,
        probe: {
          stat: async () => {
            throw new Error("should not stat");
          },
        },
        expectedMounted: true,
      },
      {
        name: "mounted external volume with distinct st_dev",
        root: "/Volumes/ExternalNVME/infinitary",
        probe: {
          stat: async (p) => {
            if (p === "/Volumes") return { isDirectory: () => true, dev: 1 };
            if (p === "/Volumes/ExternalNVME") return { isDirectory: () => true, dev: 2 };
            if (p === "/Volumes/ExternalNVME/infinitary") {
              return { isDirectory: () => true, dev: 2 };
            }
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
        },
        expectedMounted: true,
      },
      {
        name: "missing /Volumes/<vol> mount point fails closed",
        root: "/Volumes/ExternalNVME/infinitary",
        probe: {
          stat: async (p) => {
            if (p === "/Volumes") return { isDirectory: () => true, dev: 1 };
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
        },
        expectedMounted: false,
      },
      {
        name: "stale local folder under /Volumes/<vol> on boot disk (same dev) fails closed",
        root: "/Volumes/ExternalNVME/infinitary",
        probe: {
          stat: async () => ({ isDirectory: () => true, dev: 1 }),
        },
        expectedMounted: false,
      },
      {
        name: "file instead of directory at root fails closed",
        root: "/Users/sam/custom-work",
        probe: {
          stat: async () => ({ isDirectory: () => false, dev: 1 }),
        },
        expectedMounted: false,
      },
      {
        name: "absent custom folder fails closed",
        root: "/Users/sam/custom-work",
        probe: {
          stat: async () => {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
        },
        expectedMounted: false,
      },
      {
        name: "dot-dot traversal escaping /Volumes/<vol> fails closed",
        root: "/Volumes/ExternalNVME/../Users/x",
        probe: {
          stat: async (p) => {
            if (p === "/Volumes") return { isDirectory: () => true, dev: 1 };
            if (p === "/Volumes/ExternalNVME") return { isDirectory: () => true, dev: 2 };
            return { isDirectory: () => true, dev: 1 };
          },
        },
        expectedMounted: false,
      },
      {
        name: "symlink inside /Volumes/<vol> resolving onto boot disk (different dev) fails closed",
        root: "/Volumes/ExternalNVME/link-to-boot",
        probe: {
          stat: async (p) => {
            if (p === "/Volumes") return { isDirectory: () => true, dev: 1 };
            if (p === "/Volumes/ExternalNVME") return { isDirectory: () => true, dev: 2 };
            if (p === "/Volumes/ExternalNVME/link-to-boot") {
              return { isDirectory: () => true, dev: 1 };
            }
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
        },
        expectedMounted: false,
      },
    ];

    // Schema and helper reject any `..` segment before reaching the filesystem
    expect(isAbsoluteStorageRoot("/Volumes/ExternalNVME/../Users/x")).toBe(false);
    expect(isAbsoluteStorageRoot("/Volumes/ExternalNVME/..")).toBe(false);
    expect(workStorageRootSchema.safeParse("/Volumes/ExternalNVME/../Users/x").success).toBe(false);

    // Subfolder creation under a symlink leaving the volume MUST NOT call mkdir
    let mkdirCalled = false;
    const escapeCreate = await checkWorkStorageMount(
      dataDir,
      "/Volumes/ExternalNVME/link-to-boot/sub",
      {
        createSubdirIfVolumeMounted: true,
        probe: {
          stat: async (p) => {
            if (p === "/Volumes") return { isDirectory: () => true, dev: 1 };
            if (p === "/Volumes/ExternalNVME") return { isDirectory: () => true, dev: 2 };
            if (p === "/Volumes/ExternalNVME/link-to-boot") {
              return { isDirectory: () => true, dev: 1 };
            }
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
          mkdir: async () => {
            mkdirCalled = true;
          },
        },
      },
    );
    expect(escapeCreate.mounted).toBe(false);
    expect(mkdirCalled).toBe(false);

    for (const c of states) {
      const result = await checkWorkStorageMount(dataDir, c.root, { probe: c.probe });
      expect(result.mounted, c.name).toBe(c.expectedMounted);
    }

    const sandbox = makeTemp("inf-wsr-symlink-");
    const dangling = join(sandbox, "dangling-vol");
    symlinkSync(join(sandbox, "does-not-exist"), dangling);
    expect((await checkWorkStorageMount(dataDir, dangling)).mounted).toBe(false);
  });

  it("Rule 2b: unmounted volume refuses task starts, skips git worktree prune and cleanup, and preserves real git links on remount", async () => {
    const sandbox = makeTemp("inf-wsr-unmount-");
    const dataDir = join(sandbox, "userData", "work");
    const externalRoot = join(sandbox, "external-drive");
    const hiddenRoot = join(sandbox, "external-drive-unmounted");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(externalRoot, { recursive: true });
    seedLocalWorkState(dataDir);
    const origin = makeOriginRepo(sandbox);

    const storage = new WorkStorageRoot(dataDir);
    await storage.set(externalRoot);
    const copies = new WorkingCopies(dataDir, { storageRoot: storage });
    try {
      const prepared = await copies.prepare("task-keep1", { origin });
      const repoName = readdirSync(join(externalRoot, "repos"))[0];
      if (!repoName) throw new Error("expected bare repo under externalRoot/repos");
      const bareRepo = join(externalRoot, "repos", repoName);

      const localBare = join(sandbox, "local-bare.git");
      execFileSync("git", ["clone", "--bare", origin, localBare], { stdio: "pipe" });
      const linkedWt = join(externalRoot, "linked-wt");
      execFileSync("git", ["worktree", "add", "-b", "wt-keep", linkedWt, "HEAD"], {
        cwd: localBare,
        stdio: "pipe",
      });
      const adminDir = join(localBare, "worktrees", "linked-wt");
      expect(existsSync(adminDir)).toBe(true);

      renameSync(externalRoot, hiddenRoot);
      expect(await storage.isMounted()).toBe(false);
      expect(await isPruneBlocked()).toBe(true);

      await expect(copies.prepare("task-new2", { origin })).rejects.toThrow(
        WorkStorageUnmountedError,
      );
      expect(existsSync(externalRoot)).toBe(false);

      await git(localBare, ["worktree", "prune"]);
      expect(existsSync(adminDir)).toBe(true);

      copies.sweep();
      expect(copies.list()).toEqual([]);
      expect(existsSync(externalRoot)).toBe(false);

      const cleanupResult = await cleanUp({ dataDir, background: null });
      expect(cleanupResult.unreadable).toContain(join(externalRoot, "worktrees"));
      expect(cleanupResult.unreadable).toContain(join(externalRoot, "repos"));

      renameSync(hiddenRoot, externalRoot);
      expect(await storage.isMounted()).toBe(true);
      expect(await isPruneBlocked()).toBe(false);

      expect(existsSync(prepared.dir)).toBe(true);
      const wtList = execFileSync("git", ["worktree", "list", "--porcelain"], {
        cwd: bareRepo,
        encoding: "utf8",
      });
      expect(wtList).toContain(resolve(prepared.dir));
      const localWtList = execFileSync("git", ["worktree", "list", "--porcelain"], {
        cwd: localBare,
        encoding: "utf8",
      });
      expect(localWtList).toContain(resolve(linkedWt));
    } finally {
      copies.dispose();
    }
  });

  it("Rule 3: switching storage roots across default -> rootA -> rootB -> default preserves all prior git worktrees", async () => {
    const sandbox = makeTemp("inf-wsr-switch-");
    const dataDir = join(sandbox, "userData", "work");
    const rootA = join(sandbox, "vol-a");
    const rootB = join(sandbox, "vol-b");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    seedLocalWorkState(dataDir);
    const origin = makeOriginRepo(sandbox);

    const storage = new WorkStorageRoot(dataDir);
    const copies = new WorkingCopies(dataDir, { storageRoot: storage });
    try {
      const wtDefault = await copies.prepare("task-def", { origin });
      expect(wtDefault.dir).toBe(join(dataDir, "worktrees", "task-def"));

      const setA = await copies.setStorageRoot(rootA);
      expect(setA).toEqual({
        ok: true,
        root: rootA,
        mounted: true,
        worktreesDir: join(rootA, "worktrees"),
      });
      const wtA = await copies.prepare("task-roota", { origin });
      expect(wtA.dir).toBe(join(rootA, "worktrees", "task-roota"));

      const setB = await copies.setStorageRoot(rootB);
      expect(setB.root).toBe(rootB);
      const wtB = await copies.prepare("task-rootb", { origin });
      expect(wtB.dir).toBe(join(rootB, "worktrees", "task-rootb"));

      const setDef = await copies.setStorageRoot(null);
      expect(setDef.root).toBeNull();
      expect(await readWorkStorageRoot(dataDir)).toBeNull();
      const wtDef2 = await copies.prepare("task-def2", { origin });
      expect(wtDef2.dir).toBe(join(dataDir, "worktrees", "task-def2"));

      for (const dir of [wtDefault.dir, wtA.dir, wtB.dir, wtDef2.dir]) {
        expect(existsSync(join(dir, ".git"))).toBe(true);
        const head = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
          cwd: dir,
          encoding: "utf8",
        }).trim();
        expect(head).toBe("true");
      }

      expect(existsSync(join(dataDir, "home.json"))).toBe(true);
      expect(existsSync(join(dataDir, "accounts", "registry.json"))).toBe(true);
      expect(existsSync(join(dataDir, "forges", "health.log"))).toBe(true);
      expect(existsSync(join(dataDir, "running.lock"))).toBe(true);
    } finally {
      copies.dispose();
    }
  });

  it("Rule 4: corrupt storage-root.json fails closed until explicit set(), and layout subscribers follow reload and set", async () => {
    const sandbox = makeTemp("inf-wsr-corrupt-");
    const dataDir = join(sandbox, "userData", "work");
    const validRoot = join(sandbox, "vol-valid");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(validRoot, { recursive: true });
    const origin = makeOriginRepo(sandbox);

    // Corrupt storage-root.json MUST fail closed (never fall back to mounted boot disk)
    writeFileSync(join(dataDir, STORAGE_ROOT_FILE), "{not valid json", { mode: 0o600 });
    const corruptStorage = new WorkStorageRoot(dataDir);
    const copies = new WorkingCopies(dataDir, { storageRoot: corruptStorage });
    try {
      await corruptStorage.ready();
      expect(corruptStorage.isMountedSync()).toBe(false);
      expect(await corruptStorage.isMounted()).toBe(false);
      expect(await isPruneBlocked()).toBe(true);
      await expect(copies.prepare("task-corrupt", { origin })).rejects.toThrow(
        WorkStorageUnmountedError,
      );

      // Explicit set() clears the corrupt-config hold and notifies subscribers
      const seen: string[] = [];
      const stop = corruptStorage.subscribe((layout) => seen.push(layout.worktreesDir));
      await corruptStorage.set(validRoot);
      stop();

      expect(corruptStorage.isMountedSync()).toBe(true);
      expect(await corruptStorage.isMounted()).toBe(true);
      expect(await isPruneBlocked()).toBe(false);
      expect(seen).toEqual([join(validRoot, "worktrees")]);

      const prepared = await copies.prepare("task-recovered", { origin });
      expect(prepared.dir).toBe(join(validRoot, "worktrees", "task-recovered"));
    } finally {
      copies.dispose();
    }

    // Fresh WorkStorageRoot + WorkingCopies constructed before ready() updates layout on reload
    const freshStorage = new WorkStorageRoot(dataDir);
    const seenFresh: string[] = [];
    const stopFresh = freshStorage.subscribe((layout) => seenFresh.push(layout.worktreesDir));
    const freshCopies = new WorkingCopies(dataDir, { storageRoot: freshStorage });
    try {
      await freshStorage.ready();
      stopFresh();
      expect(freshStorage.configuredRoot).toBe(validRoot);
      expect(seenFresh).toEqual([join(validRoot, "worktrees")]);
      expect(freshCopies.worktreesDir).toBe(join(validRoot, "worktrees"));
    } finally {
      freshCopies.dispose();
    }
  });
});
