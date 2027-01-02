import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fencedAnswer, GOOGLE_DATA_FENCE } from "@shared/outsideData";
import { X_DATA_FENCE } from "@shared/x";
import { afterEach, describe, expect, it } from "vitest";
import { fakeSession } from "../../../tests/helpers/fakeSession";
import { PlacedTasks } from "../helper/placedTasks";
import { SessionHost } from "../helper/sessionHost";
import { livePlaceOf, placeFiles } from "../integrations/livePlaces";
import { dueAmong, dueRule, rewrite } from "../integrations/outsideDataFiles";
import type { CrewCore } from "../orchestrator/crewCore";
import type { TaskRuntime } from "../orchestrator/crewRuntime";
import { CrewSessions } from "../orchestrator/crewSessions";
import { appPathsFor, crewmateSessionsDir } from "../paths";
import type { ModelSession, SessionFactory } from "../session/session";
import { encodeClaudeProjectDir } from "./claudeTranscript";
import {
  type PruneRetiredWorktreeFoldersOptions,
  pruneRetiredWorktreeFolders,
  RetiredClaudeWorktreeFolders,
} from "./pruneRetiredWorktreeFolders";

const tempDirs: string[] = [];

function makeSandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), "inf-claude-prune-"));
  tempDirs.push(dir);
  return dir;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

type Fixture = {
  root: string;
  homeDir: string;
  terminalFolder: string;
  accountFolder: string;
  userData: string;
  worktreesDir: string;
  worktreePoolDir: string;
  trashDir: string;
  taskId: string;
  sessionId: string;
  encodedWorktree: string;
  projectFolder: string;
  taskDir: string;
  taskSessionsDir: string;
  sessionContent: string;
  subagentContent: string;
  toolResultContent: string;
  options: PruneRetiredWorktreeFoldersOptions;
};

function createEligibleFixture(
  overrides: Partial<PruneRetiredWorktreeFoldersOptions> = {},
): Fixture {
  const root = makeSandbox();
  const homeDir = join(root, "home");
  const terminalFolder = join(homeDir, ".claude");
  const accountFolder = join(homeDir, ".claude-infinitary-acct1");
  const userData = join(root, "userData");
  const paths = appPathsFor(userData);
  const taskId = "a1b2c3d4";
  const sessionId = "11111111-2222-3333-4444-555555555555";

  mkdirSync(terminalFolder, { recursive: true });
  mkdirSync(paths.worktreesDir, { recursive: true });
  mkdirSync(paths.worktreePoolDir, { recursive: true });

  const worktreePath = join(paths.worktreesDir, taskId);
  const encodedWorktree = encodeClaudeProjectDir(worktreePath);
  const projectFolder = join(accountFolder, "projects", encodedWorktree);
  const taskDir = join(paths.crewmatesDir, taskId);
  const taskSessionsDir = crewmateSessionsDir(paths, taskId);

  const sessionContent = '{"type":"user","uuid":"u1","message":{"content":"hello"}}\n';
  const subagentContent =
    '{"type":"assistant","uuid":"a1","message":{"content":"subagent reply"}}\n';
  const toolResultContent = "tool output line 1\ntool output line 2\n";

  mkdirSync(join(projectFolder, sessionId, "subagents"), { recursive: true });
  mkdirSync(join(projectFolder, sessionId, "tool-results"), { recursive: true });
  writeFileSync(join(projectFolder, `${sessionId}.jsonl`), sessionContent, "utf8");
  writeFileSync(join(projectFolder, "sessions-index.json"), '{"version":1}\n', "utf8");
  writeFileSync(
    join(projectFolder, sessionId, "subagents", "agent-01.jsonl"),
    subagentContent,
    "utf8",
  );
  writeFileSync(
    join(projectFolder, sessionId, "tool-results", "toolu_01.txt"),
    toolResultContent,
    "utf8",
  );

  mkdirSync(taskSessionsDir, { recursive: true });
  writeFileSync(join(taskSessionsDir, `${sessionId}.jsonl`), sessionContent, "utf8");

  const options: PruneRetiredWorktreeFoldersOptions = {
    terminalFolder: () => terminalFolder,
    worktreesDir: paths.worktreesDir,
    worktreePoolDir: paths.worktreePoolDir,
    liveWorktreeDirs: () => [],
    protectedWorkDirs: [paths.firstmateHomeDir, paths.supervisionHomeDir],
    isTaskClosed: (id) => id === taskId,
    hasOpenSession: () => false,
    taskSessionsDir: (id) => crewmateSessionsDir(paths, id),
    trashDir: paths.worktreeTrashDir,
    ...overrides,
  };

  return {
    root,
    homeDir,
    terminalFolder,
    accountFolder,
    userData,
    worktreesDir: paths.worktreesDir,
    worktreePoolDir: paths.worktreePoolDir,
    trashDir: paths.worktreeTrashDir,
    taskId,
    sessionId,
    encodedWorktree,
    projectFolder,
    taskDir,
    taskSessionsDir,
    sessionContent,
    subagentContent,
    toolResultContent,
    options,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("pruneRetiredWorktreeFolders", () => {
  it("copies and verifies subagents/ and tool-results/ beside the app copy, then prunes the retired folder", async () => {
    const fx = createEligibleFixture();

    const result = await pruneRetiredWorktreeFolders(fx.options);

    expect(result.kept).toEqual([]);
    expect(result.pruned).toEqual([
      {
        accountFolder: fx.accountFolder,
        projectFolder: fx.projectFolder,
        taskId: fx.taskId,
        sessionsVerified: 1,
        sidecarsCopied: 2,
      },
    ]);
    expect(existsSync(fx.projectFolder)).toBe(false);

    const copiedSubagent = join(fx.taskSessionsDir, fx.sessionId, "subagents", "agent-01.jsonl");
    const copiedToolResult = join(fx.taskSessionsDir, fx.sessionId, "tool-results", "toolu_01.txt");
    expect(readFileSync(copiedSubagent, "utf8")).toBe(fx.subagentContent);
    expect(sha256(readFileSync(copiedSubagent, "utf8"))).toBe(sha256(fx.subagentContent));
    expect(readFileSync(copiedToolResult, "utf8")).toBe(fx.toolResultContent);
    expect(sha256(readFileSync(copiedToolResult, "utf8"))).toBe(sha256(fx.toolResultContent));
  });

  it("condition 1a: never touches ~/.claude terminal folder even when all other conditions hold", async () => {
    const fx = createEligibleFixture();
    const terminalProject = join(fx.terminalFolder, "projects", fx.encodedWorktree);
    mkdirSync(terminalProject, { recursive: true });
    writeFileSync(join(terminalProject, `${fx.sessionId}.jsonl`), fx.sessionContent, "utf8");
    // Ensure terminal copy is older so it does not trigger condition 3 on the managed folder.
    const older = new Date(Date.now() - 60_000);
    utimesSync(join(terminalProject, `${fx.sessionId}.jsonl`), older, older);

    const result = await pruneRetiredWorktreeFolders(fx.options);

    expect(result.pruned).toHaveLength(1);
    expect(result.pruned[0]?.accountFolder).toBe(fx.accountFolder);
    expect(existsSync(terminalProject)).toBe(true);
  });

  it("condition 1b: keeps first mate and non-worktree folders", async () => {
    const fx = createEligibleFixture();
    const paths = appPathsFor(fx.userData);
    const firstmateProject = join(
      fx.accountFolder,
      "projects",
      encodeClaudeProjectDir(paths.firstmateHomeDir),
    );
    const unrelatedProject = join(fx.accountFolder, "projects", "-Users-person-Documents-notes");
    mkdirSync(firstmateProject, { recursive: true });
    mkdirSync(unrelatedProject, { recursive: true });
    writeFileSync(join(firstmateProject, `${fx.sessionId}.jsonl`), fx.sessionContent, "utf8");
    writeFileSync(join(unrelatedProject, `${fx.sessionId}.jsonl`), fx.sessionContent, "utf8");

    const result = await pruneRetiredWorktreeFolders(fx.options);

    expect(existsSync(firstmateProject)).toBe(true);
    expect(existsSync(unrelatedProject)).toBe(true);
    expect(result.kept.find((k) => k.projectFolder === firstmateProject)?.reason).toBe(
      "protected-folder",
    );
    expect(result.kept.find((k) => k.projectFolder === unrelatedProject)?.reason).toBe(
      "not-worktree-folder",
    );
  });

  it("condition 1c: keeps pooled worktree folders", async () => {
    const fx = createEligibleFixture();
    const pooledPath = join(fx.worktreePoolDir, "repo123", "1700000000-slot1");
    const pooledProject = join(fx.accountFolder, "projects", encodeClaudeProjectDir(pooledPath));
    mkdirSync(pooledProject, { recursive: true });
    writeFileSync(join(pooledProject, `${fx.sessionId}.jsonl`), fx.sessionContent, "utf8");

    const result = await pruneRetiredWorktreeFolders(fx.options);

    expect(existsSync(pooledProject)).toBe(true);
    expect(result.kept.find((k) => k.projectFolder === pooledProject)?.reason).toBe(
      "pooled-worktree",
    );
  });

  it("condition 1d: keeps folder when worktree path still exists on disk", async () => {
    const fx = createEligibleFixture();
    mkdirSync(join(fx.worktreesDir, fx.taskId), { recursive: true });

    const result = await pruneRetiredWorktreeFolders(fx.options);

    expect(result.pruned).toEqual([]);
    expect(result.kept).toHaveLength(1);
    expect(result.kept[0]?.reason).toBe("worktree-exists");
    expect(existsSync(fx.projectFolder)).toBe(true);
  });

  it("condition 1e: keeps folder when worktree is listed as live", async () => {
    const fx = createEligibleFixture({
      liveWorktreeDirs: () => [join(fx.worktreesDir, fx.taskId)],
    });

    const result = await pruneRetiredWorktreeFolders(fx.options);

    expect(result.pruned).toEqual([]);
    expect(result.kept[0]?.reason).toBe("live-worktree");
    expect(existsSync(fx.projectFolder)).toBe(true);
  });

  it("condition 2a: keeps folder when task is not closed or unknown", async () => {
    const fx = createEligibleFixture({ isTaskClosed: () => false });

    const result = await pruneRetiredWorktreeFolders(fx.options);

    expect(result.pruned).toEqual([]);
    expect(result.kept[0]?.reason).toBe("task-not-closed");
    expect(existsSync(fx.projectFolder)).toBe(true);
  });

  it("condition 2b: keeps folder when task has an open session", async () => {
    const fx = createEligibleFixture({ hasOpenSession: () => true });

    const result = await pruneRetiredWorktreeFolders(fx.options);

    expect(result.pruned).toEqual([]);
    expect(result.kept[0]?.reason).toBe("session-open");
    expect(existsSync(fx.projectFolder)).toBe(true);
  });

  it("condition 3a: keeps folder when app durable copy is missing", async () => {
    const fx = createEligibleFixture();
    rmSync(join(fx.taskSessionsDir, `${fx.sessionId}.jsonl`));

    const result = await pruneRetiredWorktreeFolders(fx.options);

    expect(result.pruned).toEqual([]);
    expect(result.kept[0]?.reason).toBe("missing-app-copy");
    expect(existsSync(fx.projectFolder)).toBe(true);
  });

  it("condition 3b: keeps folder when session JSONL size differs from app copy", async () => {
    const fx = createEligibleFixture();
    writeFileSync(
      join(fx.taskSessionsDir, `${fx.sessionId}.jsonl`),
      fx.sessionContent.slice(0, -10),
      "utf8",
    );

    const result = await pruneRetiredWorktreeFolders(fx.options);

    expect(result.pruned).toEqual([]);
    expect(result.kept[0]?.reason).toBe("size-mismatch");
    expect(existsSync(fx.projectFolder)).toBe(true);
  });

  it("condition 3c: keeps folder when session JSONL has same size but different SHA-256", async () => {
    const fx = createEligibleFixture();
    const tampered = fx.sessionContent.replace("hello", "world");
    expect(Buffer.byteLength(tampered)).toBe(Buffer.byteLength(fx.sessionContent));
    writeFileSync(join(fx.taskSessionsDir, `${fx.sessionId}.jsonl`), tampered, "utf8");

    const result = await pruneRetiredWorktreeFolders(fx.options);

    expect(result.pruned).toEqual([]);
    expect(result.kept[0]?.reason).toBe("sha256-mismatch");
    expect(existsSync(fx.projectFolder)).toBe(true);
  });

  it("condition 3d: keeps folder when another account folder holds a newer copy of the session", async () => {
    const fx = createEligibleFixture();
    const otherAccount = join(fx.homeDir, ".claude-infinitary-acct2");
    const otherProject = join(otherAccount, "projects", fx.encodedWorktree);
    mkdirSync(otherProject, { recursive: true });
    const otherSession = join(otherProject, `${fx.sessionId}.jsonl`);
    writeFileSync(otherSession, `${fx.sessionContent}{"type":"assistant","uuid":"a2"}\n`, "utf8");

    const older = new Date(Date.now() - 120_000);
    const newer = new Date(Date.now() - 5_000);
    utimesSync(join(fx.projectFolder, `${fx.sessionId}.jsonl`), older, older);
    utimesSync(otherSession, newer, newer);

    const result = await pruneRetiredWorktreeFolders(fx.options);

    expect(result.pruned).toEqual([]);
    expect(result.kept.find((k) => k.projectFolder === fx.projectFolder)?.reason).toBe(
      "newer-in-other-account",
    );
    expect(existsSync(fx.projectFolder)).toBe(true);
  });

  it("condition 4: keeps folder when a sidecar target already exists with different content (never overwrites)", async () => {
    const fx = createEligibleFixture();
    const existingTarget = join(fx.taskSessionsDir, fx.sessionId, "tool-results", "toolu_01.txt");
    mkdirSync(join(fx.taskSessionsDir, fx.sessionId, "tool-results"), { recursive: true });
    writeFileSync(existingTarget, "different durable content\n", "utf8");

    const result = await pruneRetiredWorktreeFolders(fx.options);

    expect(result.pruned).toEqual([]);
    expect(result.kept[0]?.reason).toBe("sidecar-mismatch");
    expect(existsSync(fx.projectFolder)).toBe(true);
    expect(readFileSync(existingTarget, "utf8")).toBe("different durable content\n");
  });

  it("fails closed on symlinks and unexpected entries", async () => {
    const fx = createEligibleFixture();
    symlinkSync(join(fx.root, "nonexistent"), join(fx.projectFolder, "sneaky-link"));

    const result = await pruneRetiredWorktreeFolders(fx.options);

    expect(result.pruned).toEqual([]);
    expect(result.kept[0]?.reason).toBe("symlink");
    expect(existsSync(fx.projectFolder)).toBe(true);
  });

  it("copied subagents/ and tool-results/ are on LIVE_PLACES and scrubbed by outside-words cleanup", async () => {
    const fx = createEligibleFixture();
    const readAt = 1_700_000_000_000;
    const googleSecret = "zqgmailsecret99";
    const xSecret = "zqxpostsecret88";
    const googleFenced = fencedAnswer(`Mail body ${googleSecret}`, {
      label: GOOGLE_DATA_FENCE,
      value: "0123456789abcdef",
      at: readAt,
    });
    const xFenced = fencedAnswer(`Post body ${xSecret}`, {
      label: X_DATA_FENCE,
      value: "fedcba9876543210",
      at: readAt,
    });

    const subagentFile = join(fx.projectFolder, fx.sessionId, "subagents", "agent-01.jsonl");
    const toolResultFile = join(fx.projectFolder, fx.sessionId, "tool-results", "toolu_01.txt");
    writeFileSync(
      subagentFile,
      `${JSON.stringify({ type: "user", uuid: "u2", message: { content: googleFenced } })}\n`,
      "utf8",
    );
    writeFileSync(toolResultFile, xFenced, "utf8");

    const pruned = await pruneRetiredWorktreeFolders(fx.options);
    expect(pruned.pruned).toHaveLength(1);
    expect(existsSync(fx.projectFolder)).toBe(false);

    const copiedSubagentRel = `sessions/${fx.sessionId}/subagents/agent-01.jsonl`;
    const copiedToolResultRel = `sessions/${fx.sessionId}/tool-results/toolu_01.txt`;
    expect(livePlaceOf({ root: "task", path: copiedSubagentRel })).toBe("crew-conversation");
    expect(livePlaceOf({ root: "task", path: copiedToolResultRel })).toBe("crew-conversation");

    const discovered = await placeFiles("task", fx.taskDir, "conversation");
    const copiedSubagent = join(fx.taskDir, copiedSubagentRel);
    const copiedToolResult = join(fx.taskDir, copiedToolResultRel);
    expect(discovered).toContain(copiedSubagent);
    expect(discovered).toContain(copiedToolResult);

    const rule = dueRule([
      { label: GOOGLE_DATA_FENCE, until: readAt + 1000, note: "[Google content deleted]" },
      { label: X_DATA_FENCE, until: readAt + 1000, note: "[X content deleted]" },
    ]);
    const found = await dueAmong(discovered, rule, []);
    expect(found.due.map((d) => d.file)).toContain(copiedSubagent);
    expect(found.due.map((d) => d.file)).toContain(copiedToolResult);

    for (const dueFile of found.due) {
      await rewrite(dueFile.file, rule, []);
    }

    expect(readFileSync(copiedSubagent, "utf8")).not.toContain(googleSecret);
    expect(readFileSync(copiedSubagent, "utf8")).toContain("[Google content deleted]");
    expect(readFileSync(copiedToolResult, "utf8")).not.toContain(xSecret);
    expect(readFileSync(copiedToolResult, "utf8")).toContain("[X content deleted]");
  });

  it("shares the same owner cleanly with a work computer's PlacedTasks layout", async () => {
    const root = makeSandbox();
    const homeDir = join(root, "home");
    const terminalFolder = join(homeDir, ".claude");
    const accountFolder = join(homeDir, ".claude-infinitary-workacct");
    const workDataDir = join(root, "work");
    const worktreesDir = join(workDataDir, "worktrees");
    mkdirSync(terminalFolder, { recursive: true });
    mkdirSync(worktreesDir, { recursive: true });

    const placedTasks = new PlacedTasks(workDataDir, worktreesDir);
    const closedTask = "w1111111";
    const openTask = "w2222222";
    const closedSession = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const openSession = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
    const jsonl = '{"type":"user","uuid":"u1","message":{"content":"remote task"}}\n';

    placedTasks.ensure(closedTask);
    placedTasks.writeState(closedTask, { turn: 1, seq: 1, kept: 1, closed: true });
    writeFileSync(join(placedTasks.folders(closedTask).sessions, `${closedSession}.jsonl`), jsonl);

    placedTasks.ensure(openTask);
    placedTasks.writeState(openTask, { turn: 1, seq: 1, kept: 1, closed: false });
    writeFileSync(join(placedTasks.folders(openTask).sessions, `${openSession}.jsonl`), jsonl);

    const closedProject = join(
      accountFolder,
      "projects",
      encodeClaudeProjectDir(join(worktreesDir, closedTask)),
    );
    const openProject = join(
      accountFolder,
      "projects",
      encodeClaudeProjectDir(join(worktreesDir, openTask)),
    );
    mkdirSync(join(closedProject, closedSession, "subagents"), { recursive: true });
    writeFileSync(join(closedProject, `${closedSession}.jsonl`), jsonl);
    writeFileSync(
      join(closedProject, closedSession, "subagents", "sub.jsonl"),
      '{"type":"assistant","uuid":"s1"}\n',
    );
    mkdirSync(openProject, { recursive: true });
    writeFileSync(join(openProject, `${openSession}.jsonl`), jsonl);

    const owner = new RetiredClaudeWorktreeFolders({
      terminalFolder: () => terminalFolder,
      worktreesDir,
      worktreePoolDir: join(workDataDir, "worktree-pool"),
      liveWorktreeDirs: () =>
        placedTasks
          .list()
          .filter((task) => !placedTasks.state(task).closed)
          .map((task) => placedTasks.folders(task).work),
      isTaskClosed: (taskId) => placedTasks.has(taskId) && placedTasks.state(taskId).closed,
      hasOpenSession: () => false,
      taskSessionsDir: (taskId) => placedTasks.folders(taskId).sessions,
      trashDir: join(workDataDir, "worktree-trash"),
    });

    const result = await owner.sweep();
    await placedTasks.closeOutboxes();

    expect(result.pruned.map((p) => p.taskId)).toEqual([closedTask]);
    expect(existsSync(closedProject)).toBe(false);
    expect(
      existsSync(
        join(placedTasks.folders(closedTask).sessions, closedSession, "subagents", "sub.jsonl"),
      ),
    ).toBe(true);
    expect(existsSync(openProject)).toBe(true);
  });

  it("keeps folder when another managed account's projects/ directory cannot be read (fails closed)", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const fx = createEligibleFixture();
    const otherAccount = join(fx.homeDir, ".claude-infinitary-unreadable");
    const otherProjects = join(otherAccount, "projects");
    mkdirSync(otherProjects, { recursive: true });
    chmodSync(otherProjects, 0o000);
    try {
      const result = await pruneRetiredWorktreeFolders(fx.options);
      expect(result.pruned).toEqual([]);
      expect(existsSync(fx.projectFolder)).toBe(true);
    } finally {
      chmodSync(otherProjects, 0o700);
    }
  });

  it("keeps folder when a sibling managed account folder is a symlink (fails closed)", async () => {
    const fx = createEligibleFixture();
    const realTarget = join(fx.root, "external-account");
    mkdirSync(realTarget, { recursive: true });
    symlinkSync(realTarget, join(fx.homeDir, ".claude-infinitary-linked"));

    const result = await pruneRetiredWorktreeFolders(fx.options);
    expect(result.pruned).toEqual([]);
    expect(existsSync(fx.projectFolder)).toBe(true);
  });

  it("keeps folder when a project directory in another account is a symlink (fails closed)", async () => {
    const fx = createEligibleFixture();
    const otherAccount = join(fx.homeDir, ".claude-infinitary-acct2");
    const otherProjects = join(otherAccount, "projects");
    const realTarget = join(fx.root, "external-project");
    mkdirSync(otherProjects, { recursive: true });
    mkdirSync(realTarget, { recursive: true });
    symlinkSync(realTarget, join(otherProjects, fx.encodedWorktree));

    const result = await pruneRetiredWorktreeFolders(fx.options);
    expect(result.pruned).toEqual([]);
    expect(existsSync(fx.projectFolder)).toBe(true);
  });

  it("pre-removal recheck catches a newer copy written in another account folder during the sweep", async () => {
    const fx = createEligibleFixture();
    const otherAccount = join(fx.homeDir, ".claude-infinitary-acct2");
    const otherProject = join(otherAccount, "projects", fx.encodedWorktree);
    let checks = 0;

    const result = await pruneRetiredWorktreeFolders({
      ...fx.options,
      hasOpenSession: () => {
        checks += 1;
        // On the second call (pre-removal recheck), simulate a newer copy appearing in another account.
        if (checks === 2) {
          mkdirSync(otherProject, { recursive: true });
          const newerPath = join(otherProject, `${fx.sessionId}.jsonl`);
          writeFileSync(newerPath, `${fx.sessionContent}{"type":"assistant","uuid":"late"}\n`);
          const future = new Date(Date.now() + 60_000);
          utimesSync(newerPath, future, future);
        }
        return false;
      },
    });

    expect(result.pruned).toEqual([]);
    expect(result.kept[0]?.reason).toBe("recheck-failed");
    expect(existsSync(fx.projectFolder)).toBe(true);
  });

  it("CrewSessions.hasOpenSession stays true until session.closed() settles, blocking close-window prune", async () => {
    const fx = createEligibleFixture();
    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const fakeSession = {
      isStreaming: () => false,
      subscribe: () => () => {},
      dispose: () => {},
      closed: () => closedPromise,
    } as unknown as ModelSession;

    const tasksMap = new Map<string, TaskRuntime>();
    const runtime = {
      id: fx.taskId,
      session: fakeSession,
      turn: { closing: true },
    } as unknown as TaskRuntime;
    tasksMap.set(fx.taskId, runtime);

    const sessions = new CrewSessions({
      tasks: tasksMap,
      moves: { isMoving: () => false },
      turns: { turnOver: () => {} },
      jobEnds: { clientEnding: () => false, clientClosed: () => {}, clientEnded: () => {} },
      updates: { savedHere: () => false },
      unsaved: { attempt: (_id: string, _what: string, fn: () => void) => fn() },
    } as unknown as CrewCore);

    // Release session and remove runtime from map before session.closed() settles (the close hole).
    sessions.releaseSession(runtime, true);
    tasksMap.delete(fx.taskId);

    const owner = new RetiredClaudeWorktreeFolders({
      ...fx.options,
      hasOpenSession: (id) => sessions.hasOpenSession(id),
    });

    expect(sessions.hasOpenSession(fx.taskId)).toBe(true);
    const duringClose = await owner.sweep();
    expect(duringClose.pruned).toEqual([]);
    expect(duringClose.kept[0]?.reason).toBe("session-open");
    expect(existsSync(fx.projectFolder)).toBe(true);

    resolveClosed();
    await closedPromise;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(sessions.hasOpenSession(fx.taskId)).toBe(false);
    const afterClose = await owner.sweep();
    expect(afterClose.pruned).toHaveLength(1);
    expect(existsSync(fx.projectFolder)).toBe(false);
  });

  it("SessionHost.hasOpenSession stays true during closeTask until session.closed() settles", async () => {
    const root = makeSandbox();
    const homeDir = join(root, "home");
    const terminalFolder = join(homeDir, ".claude");
    const accountFolder = join(homeDir, ".claude-infinitary-workclose");
    const workDataDir = join(root, "work");
    const worktreesDir = join(workDataDir, "worktrees");
    mkdirSync(terminalFolder, { recursive: true });
    mkdirSync(worktreesDir, { recursive: true });

    const placedTasks = new PlacedTasks(workDataDir, worktreesDir);
    const taskId = "w9999999";
    const sessionId = "cccccccc-dddd-eeee-ffff-111111111111";
    const jsonl = '{"type":"user","uuid":"u1","message":{"content":"closing remote"}}\n';

    let resolveClosed!: () => void;
    let disposeCalled!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const disposeSeen = new Promise<void>((resolve) => {
      disposeCalled = resolve;
    });

    const baseSession = fakeSession({
      sessionId,
      resume: { backend: "claude", sessionId },
    });
    const controlledSession: ModelSession = {
      ...baseSession,
      dispose: () => {
        disposeCalled();
      },
      closed: () => closedPromise,
    };

    const factory: SessionFactory = {
      backend: "claude",
      controlProfile: baseSession.controlProfile,
      open: async () => controlledSession,
    };

    const host = new SessionHost({
      tasks: placedTasks,
      factories: { claude: factory },
      bind: async () => ({ backend: "claude", accountId: "test-account" }),
      ask: async () => ({}),
      log: () => {},
    });

    try {
      await host.answer("inf:session:open", [
        {
          orderId: "open-1",
          task: taskId,
          spec: {
            binding: { backend: "claude" },
            thinking: { level: "off" },
            tools: [],
            appCommandTool: true,
            instructions: "test",
          },
        },
      ]);

      writeFileSync(join(placedTasks.folders(taskId).sessions, `${sessionId}.jsonl`), jsonl);
      const projectFolder = join(
        accountFolder,
        "projects",
        encodeClaudeProjectDir(join(worktreesDir, taskId)),
      );
      mkdirSync(projectFolder, { recursive: true });
      writeFileSync(join(projectFolder, `${sessionId}.jsonl`), jsonl);

      const owner = new RetiredClaudeWorktreeFolders({
        terminalFolder: () => terminalFolder,
        worktreesDir,
        worktreePoolDir: join(workDataDir, "worktree-pool"),
        liveWorktreeDirs: () => [],
        isTaskClosed: (id) => placedTasks.has(id) && placedTasks.state(id).closed,
        hasOpenSession: (id) => host.hasOpenSession(id),
        taskSessionsDir: (id) => placedTasks.folders(id).sessions,
        trashDir: join(workDataDir, "worktree-trash"),
      });

      // Start close; it writes closed=true and nulls held.session before awaiting session.closed().
      const closing = host.answer("inf:session:close", [{ orderId: "close-1", task: taskId }]);
      await disposeSeen;

      expect(placedTasks.state(taskId).closed).toBe(true);
      expect(host.hasOpenSession(taskId)).toBe(true);
      const duringClose = await owner.sweep();
      expect(duringClose.pruned).toEqual([]);
      expect(duringClose.kept[0]?.reason).toBe("session-open");
      expect(existsSync(projectFolder)).toBe(true);

      // Once session.closed() settles, hasOpenSession becomes false and the next sweep prunes.
      resolveClosed();
      await closing;
      expect(host.hasOpenSession(taskId)).toBe(false);
      const afterClose = await owner.sweep();
      expect(afterClose.pruned).toHaveLength(1);
      expect(existsSync(projectFolder)).toBe(false);
    } finally {
      resolveClosed();
      await host.close();
    }
  });
});
