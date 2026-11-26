/**
 * E52 — screens the stall watchdog recognizes, and the parts of a capture it
 * ignores when deciding whether a pane has made progress. Text only: nothing
 * here touches tmux.
 */

export type StallPatternName = 'usage_limit';

export interface StallPatternMatch {
  name: StallPatternName;
  /** `menu`: waiting at the rate-limit menu. `stopped`: Claude gave up and shows a limit notice. */
  variant: 'menu' | 'stopped';
  /** The reset time exactly as the screen words it (e.g. `5am`), or null when none is shown. */
  resetsAt: string | null;
}

const TIME = String.raw`(?:[A-Z][a-z]{2} \d{1,2},? (?:at )?)?\d{1,2}(?::\d{2})?\s?[ap]m(?:\s?\([A-Za-z_+\-/ ]+\))?`;
const MENU_RESET = new RegExp(String.raw`continue automatically at (${TIME})`, 'i');
const NOTICE_RESET = new RegExp(String.raw`\bresets?(?: at)? (${TIME})`, 'i');

const MENU_FOOTER = /^\s*Enter to confirm\s*·\s*Esc to cancel/;
const MENU_TITLE = /^\s*What do you want to do\?\s*$/;
const MENU_STOP_OPTION = /^\s*(?:❯\s*)?\d\.\s*Stop and wait for (?:the )?limit to reset/;
/** How far above the menu footer its title may sit. */
const MENU_HEIGHT = 12;

/** A notice Claude Code prints itself (`⏺` / `⎿` lines), not text that merely mentions a limit. */
const STOPPED_NOTICE = [
  /^\s*⏺\s*Automatic continue stopped after repeated usage limit hits/,
  /^\s*⎿\s*(?:You[’']ve (?:hit|reached) your .*limit|Claude (?:AI )?usage limit reached|.*(?:5-hour|weekly|session) limit reached).*\bresets?\b/i,
];

/**
 * The known blocking screen showing now, or null. Matching is anchored to the
 * live end of the screen: the menu must be the last thing on it, and a limit
 * notice counts only while no newer `⏺` output follows it, so an old notice
 * left in scrollback, or a conversation that quotes one, does not match.
 */
export function matchStallPattern(screen: string): StallPatternMatch | null {
  const lines = screen.split('\n').map((l) => l.trimEnd()).filter((l) => l.length > 0);

  const footer = findLastIndex(lines, (l) => MENU_FOOTER.test(l));
  if (footer >= 0 && footer >= lines.length - 2) {
    const menu = lines.slice(Math.max(0, footer - MENU_HEIGHT), footer);
    if (menu.some((l) => MENU_TITLE.test(l)) && menu.some((l) => MENU_STOP_OPTION.test(l))) {
      return { name: 'usage_limit', variant: 'menu', resetsAt: firstMatch(menu, MENU_RESET) ?? lastNoticeReset(lines) };
    }
  }

  const notice = findLastIndex(lines, (l) => STOPPED_NOTICE.some((p) => p.test(l)));
  if (notice >= 0 && !lines.slice(notice + 1).some((l) => /^\s*⏺/.test(l))) {
    return { name: 'usage_limit', variant: 'stopped', resetsAt: firstMatch(lines.slice(notice, notice + 3), NOTICE_RESET) };
  }
  return null;
}

/** Lines that change on an idle or blocked pane without the pane doing anything. */
const NOISE = [
  /^\s*←/, // a channel message queued into the pane
  /uncached\s*·\s*\/clear to start fresh/, // idle footer hint
];

/**
 * The lines of a capture that show what the pane itself is doing. A pane has
 * progressed when a sample holds a line the one before it did not: queued
 * messages are dropped here, and lines that only scroll away add nothing.
 */
export function progressLines(screen: string): string[] {
  return screen
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0 && !NOISE.some((p) => p.test(l)));
}

function findLastIndex(lines: string[], test: (line: string) => boolean): number {
  for (let i = lines.length - 1; i >= 0; i--) if (test(lines[i]!)) return i;
  return -1;
}

function firstMatch(lines: string[], pattern: RegExp): string | null {
  for (const line of lines) {
    const m = pattern.exec(line);
    if (m) return m[1]!;
  }
  return null;
}

/** The newest `resets <time>` on a Claude Code notice line, for a menu that only says "shortly". */
function lastNoticeReset(lines: string[]): string | null {
  return firstMatch(lines.filter((l) => /^\s*[⏺⎿]/.test(l)).reverse(), NOTICE_RESET);
}
