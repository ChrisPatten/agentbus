/**
 * E52 — stall watchdog config. The schema (src/config/schema.ts) leaves every
 * field optional; this applies the defaults.
 */
export interface WatchdogConfigInput {
  enabled?: boolean;
  observe_only?: boolean;
  sample_interval_ms?: number;
  stall_after_ms?: number;
  alert_contact?: string;
  alert_channel?: string;
  alert_after_ms?: number;
  pattern_alert_after_ms?: number;
  remind_after_ms?: number;
}

export interface ResolvedWatchdogConfig {
  enabled: boolean;
  observe_only: boolean;
  sample_interval_ms: number;
  stall_after_ms: number;
  /** Bare contact id (a `contact:` prefix in config is dropped). */
  alert_contact: string | undefined;
  alert_channel: string | undefined;
  alert_after_ms: number;
  pattern_alert_after_ms: number;
  remind_after_ms: number;
}

export const DEFAULT_WATCHDOG_SAMPLE_INTERVAL_MS = 30_000;
export const DEFAULT_WATCHDOG_STALL_AFTER_MS = 300_000;
export const DEFAULT_WATCHDOG_ALERT_AFTER_MS = 900_000;
export const DEFAULT_WATCHDOG_PATTERN_ALERT_AFTER_MS = 60_000;
export const DEFAULT_WATCHDOG_REMIND_AFTER_MS = 21_600_000;

export function resolveWatchdogConfig(raw?: WatchdogConfigInput): ResolvedWatchdogConfig {
  return {
    enabled: raw?.enabled ?? true,
    observe_only: raw?.observe_only ?? true,
    sample_interval_ms: raw?.sample_interval_ms ?? DEFAULT_WATCHDOG_SAMPLE_INTERVAL_MS,
    stall_after_ms: raw?.stall_after_ms ?? DEFAULT_WATCHDOG_STALL_AFTER_MS,
    alert_contact: raw?.alert_contact?.replace(/^contact:/, '') || undefined,
    alert_channel: raw?.alert_channel || undefined,
    alert_after_ms: raw?.alert_after_ms ?? DEFAULT_WATCHDOG_ALERT_AFTER_MS,
    pattern_alert_after_ms: raw?.pattern_alert_after_ms ?? DEFAULT_WATCHDOG_PATTERN_ALERT_AFTER_MS,
    remind_after_ms: raw?.remind_after_ms ?? DEFAULT_WATCHDOG_REMIND_AFTER_MS,
  };
}
