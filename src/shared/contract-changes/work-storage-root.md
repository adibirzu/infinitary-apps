# Work-computer project storage folder

A work computer in the home's device list (`DeviceView`) may carry `storageRoot`: the configured absolute folder where that work computer stores `repos/`, `worktrees/`, `worktree-pool/`, `worktree-seeds/`, and `worktree-trash/` while keeping `home.json`, `accounts/`, `forges/`, and locks in local `userData/work/`.
A view whose hello does not list this change receives `DeviceView` without `storageRoot`, since older views read device rows strictly.
Core IPC channel `inf:devices:set-storage-root` sets or clears (`null`) a work computer's project storage folder from any controlling window.
Work order `inf:working-copy:set-storage-root` delivers the configured storage folder to a work computer that lists this change; older work computers continue using their default `userData/work/` folder.
