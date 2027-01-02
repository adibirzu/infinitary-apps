# Project storage folder

A work computer can keep its project copies (`repos/`,
`worktrees/`,
`worktree-pool/`,
`worktree-seeds/`,
and `worktree-trash/`) under a configured absolute folder — including an external volume such as `/Volumes/ExternalNVME/infinitary` — while keeping `home.json`,
`accounts/`,
`forges/`,
`running.lock`,
`route.json`,
`tasks/`,
and all other local state in local `userData/work/` (`WorkStorageRoot`,
`src/core/helper/workStorageRoot.ts`).

- **Local config.**
  The configured path is stored in `userData/work/storage-root.json` (0600) so an unmounted external volume never hides that a custom root is active.
- **Home persistence and sync.**
  The home keeps each work computer's setting in `userData/devices/storage-roots.json` (`PairingStorageRoot`,
  `src/core/devices/pairingStorageRoot.ts`),
  exposes it in Settings → Devices from any controlling window (`inf:devices:set-storage-root`),
  and pushes it to the work computer (`inf:working-copy:set-storage-root`) on change and on reconnect whenever the work computer lists `work-storage-root`.
- **Fail-closed mount guard.**
  Whenever a configured root is absent — or on POSIX external volume prefixes (`/Volumes/<vol>`,
  `/mnt/<vol>`,
  `/media/<user>/<vol>`,
  `/run/media/<user>/<vol>`) the mount point is missing or shares `st_dev` with its parent directory (a stale local folder on the boot disk) — `checkWorkStorageMount` reports unmounted:
  new task starts (`prepare`,
  `moveIn`,
  `rehearseMoveIn`) refuse fail-closed,
  `sweep` and `cleanUp` leave external paths untouched,
  and `holdingAwayCopies` (`src/core/workspace/awayCopies.ts`) skips `git worktree prune` so unmounted drives never lose git worktree links.
- **Switched roots.**
  Switching roots updates the active layout live without moving or breaking worktrees on earlier roots, keeping `keepAwayCopies` registered across prior roots.
