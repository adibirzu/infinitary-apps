import { normalizeStorageRoot, workStorageRootSchema } from "@shared/workStorageRoot";
import {
  readSaved,
  STORAGE_ROOTS_FILE,
  type StorageRootsFile,
  storageRootsFileSchema,
} from "./pairingRecords";

/**
 * Each work computer's configured project storage folder (docs/helper.md,
 * "Project storage folder"; docs/devices.md), kept in `storage-roots.json`
 * beside `devices.json`. `DevicePairing` owns this and remains the single
 * writer of the devices folder.
 */

const EMPTY: StorageRootsFile = { version: 1, devices: {} };

export class PairingStorageRoot {
  private file: StorageRootsFile = EMPTY;
  /** Unreadable this run: never overwritten, every computer reads default. */
  private unreadable = false;

  constructor(
    dir: string,
    private readonly writeFile: (file: string, value: unknown) => void,
    onProblem: (text: string) => void,
  ) {
    try {
      this.file = readSaved(dir, STORAGE_ROOTS_FILE, storageRootsFileSchema) ?? EMPTY;
    } catch {
      this.unreadable = true;
      onProblem(
        // i18n-exempt: a line in the app's log, never shown
        "The project storage folders saved for your computers cannot be read; each uses its default folder until the file is moved away.",
      );
    }
  }

  /** A work computer's configured storage root by id; undefined means default `userData/work/`. */
  of(deviceId: string): string | undefined {
    return this.file.devices[deviceId];
  }

  /** Sets or clears (`null`) a work computer's project storage folder. */
  set(deviceId: string, root: string | null): string | null {
    if (this.unreadable) {
      throw new Error(
        "The project storage folders saved for your computers cannot be read, so none can be changed until the file is moved away.",
      );
    }
    const devices = { ...this.file.devices };
    if (root === null) {
      delete devices[deviceId];
      this.save({ version: 1, devices });
      return null;
    }
    const validated = normalizeStorageRoot(workStorageRootSchema.parse(root.trim()));
    devices[deviceId] = validated;
    this.save({ version: 1, devices });
    return validated;
  }

  /** A removed device's storage folder goes with it. */
  forget(deviceId: string): void {
    if (this.unreadable || this.file.devices[deviceId] === undefined) return;
    const { [deviceId]: _gone, ...devices } = this.file.devices;
    this.save({ version: 1, devices });
  }

  private save(next: StorageRootsFile): void {
    this.writeFile(STORAGE_ROOTS_FILE, next);
    this.file = next;
  }
}
