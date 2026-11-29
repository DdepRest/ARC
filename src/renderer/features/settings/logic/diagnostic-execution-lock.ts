export type DiagnosticLockOwner =
  | 'arc065'
  | 'preset-benchmark'
  | 'bottleneck-sweep';

let currentLockOwner: DiagnosticLockOwner | null = null;

/**
 * Attempts to acquire the shared diagnostic execution lock.
 * Returns true if the lock was free and is now owned by `owner`.
 * Returns false if any owner (including the same owner) already holds the lock.
 */
export function tryAcquireDiagnosticExecutionLock(
  owner: DiagnosticLockOwner
): boolean {
  if (currentLockOwner !== null) {
    return false;
  }
  currentLockOwner = owner;
  return true;
}

/**
 * Releases the shared diagnostic execution lock if currently held by `owner`.
 * Idempotent and ignores release attempts from non-owners.
 */
export function releaseDiagnosticExecutionLock(
  owner: DiagnosticLockOwner
): void {
  if (currentLockOwner === owner) {
    currentLockOwner = null;
  }
}

/**
 * Returns the current owner of the diagnostic execution lock, or null if unlocked.
 */
export function getDiagnosticLockOwner(): DiagnosticLockOwner | null {
  return currentLockOwner;
}
