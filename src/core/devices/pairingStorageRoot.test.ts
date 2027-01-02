import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@shared/protocolVersion";
import { afterEach, describe, expect, it } from "vitest";
import { WORK_STORAGE_ROOT } from "../connection/cardCompatibility";
import { unreadLook } from "../connection/viewHello";
import { STORAGE_ROOTS_FILE } from "./pairingRecords";
import { PairingStorageRoot } from "./pairingStorageRoot";

const temps: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "inf-psr-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("PairingStorageRoot", () => {
  it("persists, normalizes, clears, and forgets per-device storage roots", () => {
    const dir = makeDir();
    const writes: Array<{ file: string; value: unknown }> = [];
    const write = (file: string, value: unknown) => {
      writes.push({ file, value });
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, file), `${JSON.stringify(value, null, 2)}\n`);
    };

    const store = new PairingStorageRoot(dir, write, () => {});
    expect(store.of("dev-1")).toBeUndefined();

    expect(store.set("dev-1", "  /Volumes/ExternalNVME/infinitary/  ")).toBe(
      "/Volumes/ExternalNVME/infinitary",
    );
    expect(store.of("dev-1")).toBe("/Volumes/ExternalNVME/infinitary");
    expect(writes.at(-1)?.file).toBe(STORAGE_ROOTS_FILE);

    // Reload from disk
    const reloaded = new PairingStorageRoot(dir, write, () => {});
    expect(reloaded.of("dev-1")).toBe("/Volumes/ExternalNVME/infinitary");

    // Reject relative path
    expect(() => reloaded.set("dev-1", "relative/path")).toThrow();

    // Clear with null
    expect(reloaded.set("dev-1", null)).toBeNull();
    expect(reloaded.of("dev-1")).toBeUndefined();

    // Forget on device removal
    reloaded.set("dev-2", "/mnt/ssd/work");
    expect(reloaded.of("dev-2")).toBe("/mnt/ssd/work");
    reloaded.forget("dev-2");
    expect(reloaded.of("dev-2")).toBeUndefined();
  });

  it("strips storageRoot for older views whose hello omits work-storage-root", () => {
    const older = unreadLook({ protocolVersion: PROTOCOL_VERSION, changes: [] });
    expect(older).toContain("storageRoot");

    const current = unreadLook({
      protocolVersion: PROTOCOL_VERSION,
      changes: [WORK_STORAGE_ROOT],
    });
    expect(current).not.toContain("storageRoot");
  });
});
