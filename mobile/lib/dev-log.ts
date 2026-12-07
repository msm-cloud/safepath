// Per-fix and lifecycle detail that only helps while debugging. Release
// builds skip it, so their logs hold only failures, queue activity and
// start/stop lines. Location values are never logged in either build
// (the no-location-in-logs lint rule enforces that).
export function devLog(...args: unknown[]): void {
  if (__DEV__) console.log(...args);
}
