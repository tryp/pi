/**
 * Default safety ceiling for agent_settled handlers. The heaviest observed settle
 * (pi-subagents pending-results sweep over a 24k-entry session, 2026-12-11)
 * completed in under 0.1s; the timeout is configurable through settings. Setting
 * this to 0 disables the watchdog.
 */
export const DEFAULT_SETTLE_WATCHDOG_MS = 30_000;
