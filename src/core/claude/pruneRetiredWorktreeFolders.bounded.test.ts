import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appPathsFor, crewmateSessionsDir } from "../paths";
import { encodeClaudeProjectDir } from "./claudeTranscript";
import { pruneRetiredWorktreeFolders } from "./pruneRetiredWorktreeFolders";

/**
 * Bounded formal check for `pruneRetiredWorktreeFolders` (upstream #3451):
 *
 * Rule: A Claude project folder is removed if and only if all four conditions
 * hold simultaneously:
 *   C1: Infinitary-managed `~/.claude-infinitary-*` folder encoding a retired,
 *       non-live, non-pooled worktree path;
 *   C2: Task is closed and has no open session;
 *   C3: Every session JSONL matches the app's durable copy by size and SHA-256,
 *       with no newer copy in another Claude folder;
 *   C4: `subagents/` and `tool-results/` copy beside the app's copy and match
 *       by size and SHA-256.
 *
 * Exhaustively tests all 2^4 = 16 combinations of (C1, C2, C3, C4) against the
 * real filesystem implementation.
 */

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("pruneRetiredWorktreeFolders bounded invariant (all 16 condition combinations)", () => {
  const allCases: { c1: boolean; c2: boolean; c3: boolean; c4: boolean }[] = [];
  for (const c1 of [false, true]) {
    for (const c2 of [false, true]) {
      for (const c3 of [false, true]) {
        for (const c4 of [false, true]) {
          allCases.push({ c1, c2, c3, c4 });
        }
      }
    }
  }

  it.each(allCases)(
    "c1=$c1 c2=$c2 c3=$c3 c4=$c4 => removes iff all four hold",
    async ({ c1, c2, c3, c4 }) => {
      const root = mkdtempSync(join(tmpdir(), "inf-claude-prune-bounded-"));
      tempDirs.push(root);

      const homeDir = join(root, "home");
      const terminalFolder = join(homeDir, ".claude");
      const accountFolder = join(homeDir, ".claude-infinitary-bounded");
      const userData = join(root, "userData");
      const paths = appPathsFor(userData);
      const taskId = "deadbeef";
      const sessionId = "99999999-8888-7777-6666-555555555555";
      const jsonl = '{"type":"user","uuid":"u1","message":{"content":"bounded check"}}\n';
      const subagent = '{"type":"assistant","uuid":"a1","message":{"content":"sub"}}\n';

      mkdirSync(terminalFolder, { recursive: true });
      mkdirSync(paths.worktreesDir, { recursive: true });
      mkdirSync(paths.worktreePoolDir, { recursive: true });

      const worktreePath = join(paths.worktreesDir, taskId);
      const encoded = encodeClaudeProjectDir(worktreePath);
      const projectFolder = join(accountFolder, "projects", encoded);
      const taskSessionsDir = crewmateSessionsDir(paths, taskId);

      mkdirSync(join(projectFolder, sessionId, "subagents"), { recursive: true });
      writeFileSync(join(projectFolder, `${sessionId}.jsonl`), jsonl, "utf8");
      writeFileSync(join(projectFolder, sessionId, "subagents", "agent.jsonl"), subagent, "utf8");

      // C1 false: worktree still exists on disk.
      if (!c1) mkdirSync(worktreePath, { recursive: true });

      // C3 true: matching durable copy; C3 false: tampered same-size durable copy.
      mkdirSync(taskSessionsDir, { recursive: true });
      writeFileSync(
        join(taskSessionsDir, `${sessionId}.jsonl`),
        c3 ? jsonl : jsonl.replace("bounded", "tamperd"),
        "utf8",
      );

      // C4 false: conflicting existing sidecar beside the app copy.
      if (!c4) {
        mkdirSync(join(taskSessionsDir, sessionId, "subagents"), { recursive: true });
        writeFileSync(
          join(taskSessionsDir, sessionId, "subagents", "agent.jsonl"),
          "conflicting durable sidecar\n",
          "utf8",
        );
      }

      const result = await pruneRetiredWorktreeFolders({
        terminalFolder: () => terminalFolder,
        worktreesDir: paths.worktreesDir,
        worktreePoolDir: paths.worktreePoolDir,
        liveWorktreeDirs: () => [],
        protectedWorkDirs: [paths.firstmateHomeDir, paths.supervisionHomeDir],
        isTaskClosed: (id) => c2 && id === taskId,
        hasOpenSession: () => false,
        taskSessionsDir: (id) => crewmateSessionsDir(paths, id),
        trashDir: paths.worktreeTrashDir,
      });

      const shouldPrune = c1 && c2 && c3 && c4;
      if (shouldPrune) {
        expect(result.pruned).toHaveLength(1);
        expect(existsSync(projectFolder)).toBe(false);
        expect(
          readFileSync(join(taskSessionsDir, sessionId, "subagents", "agent.jsonl"), "utf8"),
        ).toBe(subagent);
      } else {
        expect(result.pruned).toHaveLength(0);
        expect(existsSync(projectFolder)).toBe(true);
        expect(readFileSync(join(projectFolder, `${sessionId}.jsonl`), "utf8")).toBe(jsonl);
      }
    },
  );
});
