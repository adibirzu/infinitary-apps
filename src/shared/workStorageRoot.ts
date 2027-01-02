import { z } from "zod";

/**
 * Where a computer that runs work keeps its project copies (`repos/`,
 * `worktrees/`, `worktree-pool/`, `worktree-seeds/`, and `worktree-trash/`):
 * either its default `userData/work/` folder (`null` / absent) or a configured
 * absolute folder (including an external volume such as `/Volumes/ExternalNVME/infinitary`),
 * while `home.json`, `accounts/`, `forges/`, and locks stay in local `userData/work/`
 * (docs/helper/project-storage-folder.md).
 */

/** Matches a `..` traversal segment in either POSIX or Windows path syntax. */
const DOT_DOT_SEGMENT = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

/**
 * Matches POSIX (`/…`), Windows drive (`C:\…` / `C:/…`), or UNC (`\\server\share…`)
 * paths without NUL/newlines and without any `..` path traversal segment.
 */
export const WORK_STORAGE_ROOT_PATTERN =
  /^(?!.*(?:^|[\\/])\.\.(?:[\\/]|$))(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/\0\r\n]+\\[^\\/\0\r\n]+)[^\0\r\n]*$/;

/**
 * Whether `value` is an absolute path on POSIX (`/…`), Windows drive (`C:\…` or `C:/…`),
 * or Windows UNC (`\\server\share…`), with no NUL bytes, line breaks, or `..` segments.
 * A home on one OS can configure a work computer on another OS, so both forms pass.
 */
export function isAbsoluteStorageRoot(value: string): boolean {
  if (!value || value.length > 1024) return false;
  if (/[\0\r\n]/.test(value)) return false;
  if (DOT_DOT_SEGMENT.test(value)) return false;
  if (value.startsWith("/")) return true;
  if (/^[A-Za-z]:[\\/]/.test(value)) return true;
  if (/^\\\\[^\\]+\\[^\\]+/.test(value)) return true;
  return false;
}

/**
 * Normalizes a storage root spelling without resolving `..` (which is rejected
 * separately): for POSIX paths, collapses repeated slashes and `.` segments;
 * trims trailing separators (except bare `/` or `C:\`).
 */
export function normalizeStorageRoot(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("/")) {
    const collapsed = trimmed.replace(/\/+/g, "/");
    const parts = collapsed.split("/").filter((part) => part !== "" && part !== ".");
    return parts.length === 0 ? "/" : `/${parts.join("/")}`;
  }
  if (/^[A-Za-z]:[\\/]$/.test(trimmed)) return trimmed;
  return trimmed.replace(/[\\/]+$/, "");
}

export const workStorageRootSchema = z.string().min(1).max(1024).regex(WORK_STORAGE_ROOT_PATTERN, {
  // i18n-exempt: internal schema validation message; UI displays catalog error
  message: "The project storage folder must be an absolute path without parent (..) segments.",
});

export type WorkStorageRootPath = z.infer<typeof workStorageRootSchema>;

/** Order from home to a work computer: set or clear (`null`) its project storage folder. */
export const WORK_STORAGE_SET_ORDER = "inf:working-copy:set-storage-root" as const;

export const workStorageOrders = {
  [WORK_STORAGE_SET_ORDER]: {
    request: z.tuple([z.strictObject({ root: workStorageRootSchema.nullable() })]),
    response: z.strictObject({
      ok: z.literal(true),
      root: workStorageRootSchema.nullable(),
      mounted: z.boolean(),
      worktreesDir: z.string().min(1),
    }),
  },
} as const;
