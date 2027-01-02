import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { placedTaskIdSchema } from "@shared/workIdentity";
import { folderMounts } from "../folderMounts";
import { lstat } from "../plainFs";
import { removeUnlocking, renameUnlocking } from "../removePastRefusals";
import { encodeClaudeProjectDir, OWN_FOLDER_PREFIX } from "./claudeTranscript";

/**
 * Prunes retired worktree project folders under Infinitary-managed
 * `~/.claude-infinitary-*` account folders on both the home computer and
 * computers that run work (upstream #3451, docs/task-retention.md).
 *
 * Crew sessions run with `settingSources: []`, so Claude Code's 30-day
 * retention sweep skips them. This module is the one owner that removes a
 * retired worktree's project folder, failing closed unless all four
 * conditions hold simultaneously:
 *
 * 1. The folder is inside an Infinitary-managed `~/.claude-infinitary-*`
 *    account folder (never `~/.claude`, first mate folders, or caches) and
 *    encodes a retired worktree path under the app's `worktreesDir` that no
 *    longer exists on disk and is neither a live nor a pooled worktree.
 * 2. Its task is closed and has no open session.
 * 3. Every session JSONL in it matches the app's durable copy by size and
 *    SHA-256 (checked again just before removal), and no other Claude folder
 *    holds a newer copy of that session.
 * 4. Every file under `<sessionId>/subagents/` and `<sessionId>/tool-results/`
 *    is copied beside the app's durable copy (`<taskSessionsDir>/<sessionId>/`)
 *    and verified by size and SHA-256 before removal.
 */

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const ALLOWED_SESSION_SUBDIRS: ReadonlySet<string> = new Set(["subagents", "tool-results"]);
const ALLOWED_PROJECT_METADATA_FILES: ReadonlySet<string> = new Set(["sessions-index.json"]);

export type PruneKeepReason =
  | "not-worktree-folder"
  | "protected-folder"
  | "pooled-worktree"
  | "live-worktree"
  | "worktree-exists"
  | "worktree-unreadable"
  | "task-not-closed"
  | "session-open"
  | "no-sessions"
  | "symlink"
  | "unexpected-entry"
  | "missing-app-copy"
  | "size-mismatch"
  | "sha256-mismatch"
  | "newer-in-other-account"
  | "sidecar-copy-failed"
  | "sidecar-mismatch"
  | "mount-held"
  | "recheck-failed"
  | "remove-failed";

export type PrunedFolder = {
  accountFolder: string;
  projectFolder: string;
  taskId: string;
  sessionsVerified: number;
  sidecarsCopied: number;
};

export type KeptFolder = {
  accountFolder: string;
  projectFolder: string;
  taskId: string | null;
  reason: PruneKeepReason;
  detail?: string;
};

export type PruneRetiredWorktreeFoldersResult = {
  pruned: PrunedFolder[];
  kept: KeptFolder[];
};

export type PruneRetiredWorktreeFoldersOptions = {
  /** Returns the terminal Claude config folder (`~/.claude`). */
  terminalFolder: () => string;
  /** The app's worktrees root (`worktreesDir`). */
  worktreesDir: string;
  /** The app's warm worktree pool root (`worktreePoolDir`), when used. */
  worktreePoolDir?: string;
  /** Returns currently live worktree directories so none is ever pruned. */
  liveWorktreeDirs: () => readonly string[];
  /** Additional folders that must never be pruned (e.g. firstmate/supervision home). */
  protectedWorkDirs?: readonly string[];
  /** Returns true only when `taskId` is known and closed; unknown tasks return false. */
  isTaskClosed: (taskId: string) => boolean;
  /** Returns true when `taskId` has any open or active session. */
  hasOpenSession: (taskId: string) => boolean;
  /** Returns the durable app sessions folder for `taskId`. */
  taskSessionsDir: (taskId: string) => string;
  /** Optional trash directory for rename-then-background-delete removal. */
  trashDir?: string;
  /** Deletes a folder already moved into `trashDir` below the UI. */
  deleteInBackground?: (dir: string) => void;
  /** Optional diagnostic log callback. */
  log?: (line: string) => void;
};

type IndexedSession = {
  configDir: string;
  path: string;
  mtimeMs: number;
  unreadable?: boolean;
};

type VerifiedSession = {
  sessionId: string;
  sourcePath: string;
  sourceMtimeMs: number;
  appCopyPath: string;
  size: number;
  sha256: string;
};

type VerifiedSidecar = {
  sourcePath: string;
  targetPath: string;
  size: number;
  sha256: string;
};

/**
 * Runs one fail-closed prune pass across all Infinitary-managed
 * `~/.claude-infinitary-*` folders beside `terminalFolder()`.
 */
export async function pruneRetiredWorktreeFolders(
  options: PruneRetiredWorktreeFoldersOptions,
): Promise<PruneRetiredWorktreeFoldersResult> {
  const pruned: PrunedFolder[] = [];
  const kept: KeptFolder[] = [];

  const terminalFolder = options.terminalFolder();
  const managed = await listManagedAccountFolders(terminalFolder);
  if (!managed.ok) {
    // i18n-exempt: internal diagnostic log line, never shown to a person
    options.log?.(`retired Claude folder prune skipped: ${managed.reason}`);
    return { pruned, kept };
  }
  const managedAccountFolders = managed.folders;
  if (managedAccountFolders.length === 0) return { pruned, kept };

  const allFolders = await listAllClaudeFolders(terminalFolder);
  if (!allFolders.ok) {
    // i18n-exempt: internal diagnostic log line, never shown to a person
    options.log?.(`retired Claude folder prune skipped: ${allFolders.reason}`);
    return { pruned, kept };
  }
  const indexed = await indexClaudeSessions(allFolders.folders);
  if (!indexed.ok) {
    // i18n-exempt: internal diagnostic log line, never shown to a person
    options.log?.(`retired Claude folder prune skipped: ${indexed.reason}`);
    return { pruned, kept };
  }
  const sessionIndex = indexed.index;

  const worktreePrefixes = await encodedPrefixesOf(options.worktreesDir);
  const poolPrefixes = options.worktreePoolDir
    ? await encodedPrefixesOf(options.worktreePoolDir)
    : [];
  const protectedEncoded = await encodedSetOf(options.protectedWorkDirs ?? []);

  for (const accountFolder of managedAccountFolders) {
    const projectsDir = join(accountFolder, "projects");
    const projectsStat = await lstat(projectsDir).catch(() => null);
    if (!projectsStat || projectsStat.isSymbolicLink() || !projectsStat.isDirectory()) continue;

    let projectNames: string[];
    try {
      projectNames = (await readdir(projectsDir)).sort();
    } catch {
      continue;
    }

    for (const encodedName of projectNames) {
      const projectFolder = join(projectsDir, encodedName);
      const outcome = await evaluateAndPruneProjectFolder({
        accountFolder,
        encodedName,
        projectFolder,
        worktreePrefixes,
        poolPrefixes,
        protectedEncoded,
        sessionIndex,
        options,
      });
      if (outcome.kind === "pruned") pruned.push(outcome.entry);
      else kept.push(outcome.entry);
    }
  }

  return { pruned, kept };
}

type FolderOutcome = { kind: "pruned"; entry: PrunedFolder } | { kind: "kept"; entry: KeptFolder };

async function evaluateAndPruneProjectFolder(input: {
  accountFolder: string;
  encodedName: string;
  projectFolder: string;
  worktreePrefixes: readonly string[];
  poolPrefixes: readonly string[];
  protectedEncoded: ReadonlySet<string>;
  sessionIndex: ReadonlyMap<string, readonly IndexedSession[]>;
  options: PruneRetiredWorktreeFoldersOptions;
}): Promise<FolderOutcome> {
  const {
    accountFolder,
    encodedName,
    projectFolder,
    worktreePrefixes,
    poolPrefixes,
    protectedEncoded,
    sessionIndex,
    options,
  } = input;

  const keep = (
    taskId: string | null,
    reason: PruneKeepReason,
    detail?: string,
  ): FolderOutcome => ({
    kind: "kept",
    entry: { accountFolder, projectFolder, taskId, reason, ...(detail ? { detail } : {}) },
  });

  // Condition 1a: project folder itself must be a real directory (never follow a symlink).
  const dirStat = await lstat(projectFolder).catch(() => null);
  if (!dirStat) return keep(null, "not-worktree-folder");
  if (dirStat.isSymbolicLink()) return keep(null, "symlink");
  if (!dirStat.isDirectory()) return keep(null, "not-worktree-folder");

  // Condition 1b: never touch protected folders (first mate, supervision) or pool folders.
  if (protectedEncoded.has(encodedName)) return keep(null, "protected-folder");
  if (poolPrefixes.some((prefix) => encodedName.startsWith(prefix)))
    return keep(null, "pooled-worktree");

  // Condition 1c: must encode a direct worktree path `<worktreesDir>/<taskId>`.
  const taskId = extractTaskId(encodedName, worktreePrefixes);
  if (!taskId) return keep(null, "not-worktree-folder");

  // Condition 1d: worktree must not be live, pooled, or still present on disk.
  const worktreePath = join(options.worktreesDir, taskId);
  const liveEncoded = await encodedSetOf(options.liveWorktreeDirs());
  if (liveEncoded.has(encodedName) || isSamePathAsAny(worktreePath, options.liveWorktreeDirs())) {
    return keep(taskId, "live-worktree");
  }
  const wtPresence = await checkPathAbsent(worktreePath);
  if (wtPresence === "exists") return keep(taskId, "worktree-exists");
  if (wtPresence === "unreadable") return keep(taskId, "worktree-unreadable");

  // Condition 2: task must be closed and have no open session.
  if (!options.isTaskClosed(taskId)) return keep(taskId, "task-not-closed");
  if (options.hasOpenSession(taskId)) return keep(taskId, "session-open");

  // Inspect entries in projectFolder (fail closed on symlinks or unexpected entries).
  let entries: string[];
  try {
    entries = (await readdir(projectFolder)).sort();
  } catch (error) {
    return keep(taskId, "unexpected-entry", messageOf(error));
  }

  const sessionIds = new Set<string>();
  const sessionDirs = new Set<string>();

  for (const name of entries) {
    const entryPath = join(projectFolder, name);
    const stat = await lstat(entryPath).catch(() => null);
    if (!stat) return keep(taskId, "unexpected-entry", name);
    if (stat.isSymbolicLink()) return keep(taskId, "symlink", name);

    if (stat.isFile()) {
      if (name.endsWith(".jsonl")) {
        const id = name.slice(0, -".jsonl".length);
        if (!SESSION_ID.test(id)) return keep(taskId, "unexpected-entry", name);
        sessionIds.add(id);
        continue;
      }
      if (ALLOWED_PROJECT_METADATA_FILES.has(name)) continue;
      return keep(taskId, "unexpected-entry", name);
    }

    if (stat.isDirectory()) {
      if (!SESSION_ID.test(name)) return keep(taskId, "unexpected-entry", name);
      sessionDirs.add(name);
      continue;
    }

    return keep(taskId, "unexpected-entry", name);
  }

  if (sessionIds.size === 0) return keep(taskId, "no-sessions");

  // Every `<sessionId>/` directory must correspond to a verified `<sessionId>.jsonl` in this folder.
  for (const dirId of sessionDirs) {
    if (!sessionIds.has(dirId)) {
      return keep(taskId, "unexpected-entry", dirId);
    }
  }

  // Condition 3: every session JSONL matches the app's durable copy by size & SHA-256,
  // and no other Claude folder holds a newer copy.
  const taskSessionsDir = options.taskSessionsDir(taskId);
  const verifiedSessions: VerifiedSession[] = [];

  for (const sessionId of [...sessionIds].sort()) {
    const sourcePath = join(projectFolder, `${sessionId}.jsonl`);
    const appCopyPath = join(taskSessionsDir, `${sessionId}.jsonl`);

    const sourceStat = await lstat(sourcePath).catch(() => null);
    if (!sourceStat || sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
      return keep(taskId, "symlink", `${sessionId}.jsonl`);
    }

    const appStat = await lstat(appCopyPath).catch(() => null);
    if (!appStat || appStat.isSymbolicLink() || !appStat.isFile()) {
      return keep(taskId, "missing-app-copy", sessionId);
    }

    if (sourceStat.size !== appStat.size) {
      return keep(taskId, "size-mismatch", sessionId);
    }

    const [sourceSha, appSha] = await Promise.all([
      sha256File(sourcePath).catch(() => null),
      sha256File(appCopyPath).catch(() => null),
    ]);
    if (!sourceSha || !appSha || sourceSha !== appSha) {
      return keep(taskId, "sha256-mismatch", sessionId);
    }

    // Check that no other Claude folder holds a newer copy of this session.
    const indexed = sessionIndex.get(sessionId) ?? [];
    for (const other of indexed) {
      if (other.configDir === accountFolder) continue;
      if (other.unreadable || other.mtimeMs > sourceStat.mtimeMs) {
        return keep(taskId, "newer-in-other-account", sessionId);
      }
    }

    verifiedSessions.push({
      sessionId,
      sourcePath,
      sourceMtimeMs: sourceStat.mtimeMs,
      appCopyPath,
      size: sourceStat.size,
      sha256: sourceSha,
    });
  }

  // Condition 4: copy `subagents/` and `tool-results/` beside the app's durable copy
  // and verify every file by size and SHA-256.
  const verifiedSidecars: VerifiedSidecar[] = [];

  for (const session of verifiedSessions) {
    if (!sessionDirs.has(session.sessionId)) continue;
    const sessionDir = join(projectFolder, session.sessionId);
    const copied = await copyAndVerifySessionSidecars(
      sessionDir,
      join(taskSessionsDir, session.sessionId),
    );
    if (!copied.ok) return keep(taskId, copied.reason, copied.detail);
    verifiedSidecars.push(...copied.files);
  }

  // Mount safety check before removal.
  if ((await folderMounts(projectFolder)) !== "none") {
    return keep(taskId, "mount-held");
  }

  // Final pre-removal re-verification (TOCTOU guard).
  if (!options.isTaskClosed(taskId)) return keep(taskId, "recheck-failed");
  if (options.hasOpenSession(taskId)) return keep(taskId, "recheck-failed");
  if ((await checkPathAbsent(worktreePath)) !== "absent") {
    return keep(taskId, "recheck-failed");
  }
  if (
    (await encodedSetOf(options.liveWorktreeDirs())).has(encodedName) ||
    isSamePathAsAny(worktreePath, options.liveWorktreeDirs())
  ) {
    return keep(taskId, "recheck-failed");
  }

  // Re-check across all Claude folders (including any newly created account
  // folders) immediately before removal so a newer copy written in another
  // account during this sweep is caught, and any unreadable projects directory
  // fails closed.
  const freshFolders = await listAllClaudeFolders(options.terminalFolder());
  if (!freshFolders.ok) return keep(taskId, "recheck-failed", freshFolders.reason);
  const freshIndex = await indexClaudeSessions(freshFolders.folders);
  if (!freshIndex.ok) return keep(taskId, "recheck-failed", freshIndex.reason);

  for (const session of verifiedSessions) {
    const ok = await filesMatchBySizeAndSha256(
      session.sourcePath,
      session.appCopyPath,
      session.size,
      session.sha256,
    );
    if (!ok) return keep(taskId, "recheck-failed", session.sessionId);
    const others = freshIndex.index.get(session.sessionId) ?? [];
    for (const other of others) {
      if (other.configDir === accountFolder) continue;
      if (other.unreadable || other.mtimeMs > session.sourceMtimeMs) {
        return keep(taskId, "recheck-failed", session.sessionId);
      }
    }
  }

  for (const sidecar of verifiedSidecars) {
    const ok = await filesMatchBySizeAndSha256(
      sidecar.sourcePath,
      sidecar.targetPath,
      sidecar.size,
      sidecar.sha256,
    );
    if (!ok) return keep(taskId, "recheck-failed", sidecar.targetPath);
  }

  // All four conditions verified immediately before removal: remove the retired folder.
  try {
    await removeRetiredProjectFolder(projectFolder, taskId, options);
  } catch (error) {
    const detail = messageOf(error);
    // i18n-exempt: internal diagnostic log line, never shown to a person
    options.log?.(`could not prune retired Claude folder ${projectFolder}: ${detail}`);
    return keep(taskId, "remove-failed", detail);
  }

  return {
    kind: "pruned",
    entry: {
      accountFolder,
      projectFolder,
      taskId,
      sessionsVerified: verifiedSessions.length,
      sidecarsCopied: verifiedSidecars.length,
    },
  };
}

/**
 * Coalescing owner for sweeps on both home (startup, hourly, and task close)
 * and work computers (startup and hourly).
 */
export class RetiredClaudeWorktreeFolders {
  private running: Promise<PruneRetiredWorktreeFoldersResult> | undefined;
  private again = false;

  constructor(private readonly options: PruneRetiredWorktreeFoldersOptions) {}

  sweep(): Promise<PruneRetiredWorktreeFoldersResult> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    const run = (async (): Promise<PruneRetiredWorktreeFoldersResult> => {
      let last: PruneRetiredWorktreeFoldersResult = { pruned: [], kept: [] };
      try {
        do {
          this.again = false;
          last = await pruneRetiredWorktreeFolders(this.options);
        } while (this.again);
      } catch (error) {
        // i18n-exempt: internal diagnostic log line, never shown to a person
        this.options.log?.(`retired Claude folder prune failed: ${messageOf(error)}`);
      } finally {
        this.running = undefined;
      }
      return last;
    })();
    this.running = run;
    return run;
  }
}

type FolderListResult = { ok: true; folders: string[] } | { ok: false; reason: string };

async function listAllClaudeFolders(terminalFolder: string): Promise<FolderListResult> {
  const managed = await listManagedAccountFolders(terminalFolder);
  if (!managed.ok) return managed;
  try {
    const stat = await lstat(terminalFolder);
    if (stat.isSymbolicLink()) return { ok: false, reason: terminalFolder };
  } catch (error) {
    if (!isAbsentError(error)) return { ok: false, reason: terminalFolder };
  }
  return { ok: true, folders: [terminalFolder, ...managed.folders] };
}

async function listManagedAccountFolders(terminalFolder: string): Promise<FolderListResult> {
  const parent = dirname(terminalFolder);
  let names: string[];
  try {
    names = (await readdir(parent)).sort();
  } catch (error) {
    if (isAbsentError(error)) return { ok: true, folders: [] };
    return { ok: false, reason: parent };
  }
  const folders: string[] = [];
  for (const name of names) {
    if (!name.startsWith(OWN_FOLDER_PREFIX)) continue;
    const full = join(parent, name);
    let stat: Awaited<ReturnType<typeof lstat>>;
    try {
      stat = await lstat(full);
    } catch (error) {
      if (isAbsentError(error)) continue;
      return { ok: false, reason: full };
    }
    if (stat.isSymbolicLink()) return { ok: false, reason: full };
    if (!stat.isDirectory()) continue;
    folders.push(full);
  }
  return { ok: true, folders };
}

type SessionIndexResult =
  | { ok: true; index: Map<string, IndexedSession[]> }
  | { ok: false; reason: string };

async function indexClaudeSessions(configDirs: readonly string[]): Promise<SessionIndexResult> {
  const index = new Map<string, IndexedSession[]>();
  for (const configDir of new Set(configDirs)) {
    const projectsDir = join(configDir, "projects");
    let projectsStat: Awaited<ReturnType<typeof lstat>>;
    try {
      projectsStat = await lstat(projectsDir);
    } catch (error) {
      if (isAbsentError(error)) continue;
      return { ok: false, reason: projectsDir };
    }
    if (projectsStat.isSymbolicLink() || !projectsStat.isDirectory()) {
      return { ok: false, reason: projectsDir };
    }
    let projectNames: string[];
    try {
      projectNames = await readdir(projectsDir);
    } catch (error) {
      if (isAbsentError(error)) continue;
      return { ok: false, reason: projectsDir };
    }
    for (const dir of projectNames) {
      const dirPath = join(projectsDir, dir);
      let dirStat: Awaited<ReturnType<typeof lstat>>;
      try {
        dirStat = await lstat(dirPath);
      } catch (error) {
        if (isAbsentError(error)) continue;
        return { ok: false, reason: dirPath };
      }
      if (dirStat.isSymbolicLink()) return { ok: false, reason: dirPath };
      if (!dirStat.isDirectory()) continue;
      let files: string[];
      try {
        files = await readdir(dirPath);
      } catch (error) {
        if (isAbsentError(error)) continue;
        return { ok: false, reason: dirPath };
      }
      for (const name of files) {
        if (!name.endsWith(".jsonl")) continue;
        const id = name.slice(0, -".jsonl".length);
        if (!SESSION_ID.test(id)) continue;
        const full = join(dirPath, name);
        const stat = await lstat(full).catch((error: NodeJS.ErrnoException) =>
          isAbsentError(error) ? "absent" : null,
        );
        if (stat === "absent") continue;
        const entry: IndexedSession =
          !stat || stat.isSymbolicLink() || !stat.isFile()
            ? { configDir, path: full, mtimeMs: Number.POSITIVE_INFINITY, unreadable: true }
            : { configDir, path: full, mtimeMs: stat.mtimeMs };
        const existing = index.get(id);
        if (existing) existing.push(entry);
        else index.set(id, [entry]);
      }
    }
  }
  return { ok: true, index };
}

function isAbsentError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

type SidecarCopyOutcome =
  | { ok: true; files: VerifiedSidecar[] }
  | { ok: false; reason: PruneKeepReason; detail?: string };

async function copyAndVerifySessionSidecars(
  sourceSessionDir: string,
  targetSessionDir: string,
): Promise<SidecarCopyOutcome> {
  let subEntries: string[];
  try {
    subEntries = (await readdir(sourceSessionDir)).sort();
  } catch (error) {
    return { ok: false, reason: "sidecar-copy-failed", detail: messageOf(error) };
  }

  const verified: VerifiedSidecar[] = [];

  for (const name of subEntries) {
    const subPath = join(sourceSessionDir, name);
    const stat = await lstat(subPath).catch(() => null);
    if (!stat) return { ok: false, reason: "sidecar-copy-failed", detail: name };
    if (stat.isSymbolicLink()) return { ok: false, reason: "symlink", detail: name };
    if (!stat.isDirectory() || !ALLOWED_SESSION_SUBDIRS.has(name)) {
      return { ok: false, reason: "unexpected-entry", detail: name };
    }

    const walked = await walkPlainFiles(subPath, "");
    if (!walked.ok) return walked;

    for (const rel of walked.files) {
      const sourcePath = join(subPath, rel);
      const targetPath = join(targetSessionDir, name, rel);
      const copied = await copyAndVerifyOneFile(sourcePath, targetPath);
      if (!copied.ok) return copied;
      verified.push(copied.file);
    }
  }

  return { ok: true, files: verified };
}

async function walkPlainFiles(
  rootDir: string,
  relPrefix: string,
): Promise<
  { ok: true; files: string[] } | { ok: false; reason: PruneKeepReason; detail?: string }
> {
  const dir = relPrefix ? join(rootDir, relPrefix) : rootDir;
  let names: string[];
  try {
    names = (await readdir(dir)).sort();
  } catch (error) {
    return { ok: false, reason: "sidecar-copy-failed", detail: messageOf(error) };
  }

  const files: string[] = [];
  for (const name of names) {
    const rel = relPrefix ? join(relPrefix, name) : name;
    const full = join(rootDir, rel);
    const stat = await lstat(full).catch(() => null);
    if (!stat) return { ok: false, reason: "sidecar-copy-failed", detail: rel };
    if (stat.isSymbolicLink()) return { ok: false, reason: "symlink", detail: rel };
    if (stat.isDirectory()) {
      const nested = await walkPlainFiles(rootDir, rel);
      if (!nested.ok) return nested;
      files.push(...nested.files);
    } else if (stat.isFile()) {
      files.push(rel);
    } else {
      return { ok: false, reason: "unexpected-entry", detail: rel };
    }
  }
  return { ok: true, files };
}

async function copyAndVerifyOneFile(
  sourcePath: string,
  targetPath: string,
): Promise<
  { ok: true; file: VerifiedSidecar } | { ok: false; reason: PruneKeepReason; detail?: string }
> {
  const sourceStat = await lstat(sourcePath).catch(() => null);
  if (!sourceStat || sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
    return { ok: false, reason: "sidecar-copy-failed", detail: sourcePath };
  }

  const sourceSha = await sha256File(sourcePath).catch(() => null);
  if (!sourceSha) {
    return { ok: false, reason: "sidecar-copy-failed", detail: sourcePath };
  }

  const existingStat = await lstat(targetPath).catch((error: NodeJS.ErrnoException) =>
    error.code === "ENOENT" ? "absent" : null,
  );
  if (existingStat === null) {
    return { ok: false, reason: "sidecar-copy-failed", detail: targetPath };
  }

  if (existingStat !== "absent") {
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      return { ok: false, reason: "sidecar-mismatch", detail: targetPath };
    }
    if (existingStat.size !== sourceStat.size) {
      return { ok: false, reason: "sidecar-mismatch", detail: targetPath };
    }
    const existingSha = await sha256File(targetPath).catch(() => null);
    if (!existingSha || existingSha !== sourceSha) {
      return { ok: false, reason: "sidecar-mismatch", detail: targetPath };
    }
    return {
      ok: true,
      file: { sourcePath, targetPath, size: sourceStat.size, sha256: sourceSha },
    };
  }

  const tempPath = `${targetPath}.part-${randomUUID()}`;
  try {
    await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
    await copyFile(sourcePath, tempPath);
    const tempStat = await lstat(tempPath);
    const tempSha = await sha256File(tempPath);
    if (tempStat.size !== sourceStat.size || tempSha !== sourceSha) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      return { ok: false, reason: "sidecar-copy-failed", detail: targetPath };
    }
    await rename(tempPath, targetPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    return { ok: false, reason: "sidecar-copy-failed", detail: messageOf(error) };
  }

  const finalOk = await filesMatchBySizeAndSha256(
    sourcePath,
    targetPath,
    sourceStat.size,
    sourceSha,
  );
  if (!finalOk) {
    return { ok: false, reason: "sidecar-mismatch", detail: targetPath };
  }

  return {
    ok: true,
    file: { sourcePath, targetPath, size: sourceStat.size, sha256: sourceSha },
  };
}

async function filesMatchBySizeAndSha256(
  sourcePath: string,
  targetPath: string,
  expectedSize: number,
  expectedSha256: string,
): Promise<boolean> {
  const [sourceStat, targetStat] = await Promise.all([
    lstat(sourcePath).catch(() => null),
    lstat(targetPath).catch(() => null),
  ]);
  if (
    !sourceStat ||
    !targetStat ||
    sourceStat.isSymbolicLink() ||
    targetStat.isSymbolicLink() ||
    !sourceStat.isFile() ||
    !targetStat.isFile()
  ) {
    return false;
  }
  if (sourceStat.size !== expectedSize || targetStat.size !== expectedSize) return false;
  const [sourceSha, targetSha] = await Promise.all([
    sha256File(sourcePath).catch(() => null),
    sha256File(targetPath).catch(() => null),
  ]);
  return sourceSha === expectedSha256 && targetSha === expectedSha256;
}

async function removeRetiredProjectFolder(
  projectFolder: string,
  taskId: string,
  options: PruneRetiredWorktreeFoldersOptions,
): Promise<void> {
  if (options.trashDir) {
    await mkdir(options.trashDir, { recursive: true, mode: 0o700 });
    const trashed = join(options.trashDir, `claude-project-${taskId}-${randomUUID()}`);
    try {
      await renameUnlocking(projectFolder, trashed);
      if (options.deleteInBackground) options.deleteInBackground(trashed);
      else {
        const refusals = await removeUnlocking(trashed);
        if (refusals.length > 0) throw refusals[0];
      }
      return;
    } catch (error) {
      // Cross-device rename (e.g. ~/.claude-infinitary-* vs external userData) falls back to in-place removal.
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "EXDEV") throw error;
    }
  }
  const refusals = await removeUnlocking(projectFolder);
  if (refusals.length > 0) throw refusals[0];
}

async function encodedPrefixesOf(dir: string): Promise<string[]> {
  const forms = new Set<string>([dir, resolve(dir)]);
  const resolved = await realpath(dir).catch(() => null);
  if (resolved) forms.add(resolved);
  return [...forms].map((form) => `${encodeClaudeProjectDir(form)}-`);
}

async function encodedSetOf(dirs: readonly string[]): Promise<Set<string>> {
  const encoded = new Set<string>();
  for (const dir of dirs) {
    encoded.add(encodeClaudeProjectDir(dir));
    encoded.add(encodeClaudeProjectDir(resolve(dir)));
    const resolved = await realpath(dir).catch(() => null);
    if (resolved) encoded.add(encodeClaudeProjectDir(resolved));
  }
  return encoded;
}

function extractTaskId(encodedName: string, worktreePrefixes: readonly string[]): string | null {
  for (const prefix of worktreePrefixes) {
    if (!encodedName.startsWith(prefix)) continue;
    const suffix = encodedName.slice(prefix.length);
    if (suffix.length > 0 && placedTaskIdSchema.safeParse(suffix).success) return suffix;
  }
  return null;
}

function isSamePathAsAny(target: string, candidates: readonly string[]): boolean {
  const targetResolved = resolve(target);
  for (const candidate of candidates) {
    if (resolve(candidate) === targetResolved) return true;
  }
  return false;
}

async function checkPathAbsent(path: string): Promise<"absent" | "exists" | "unreadable"> {
  try {
    await lstat(path);
    return "exists";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unreadable";
  }
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", rejectHash);
    stream.on("end", () => resolveHash(hash.digest("hex")));
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
