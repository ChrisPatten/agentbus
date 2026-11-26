import { describe, it, expect } from 'vitest';
import { matchStallPattern, progressLines } from './stall-patterns.js';

const queued = '← agentbus: New message from system:scheduler via system:peggy (topic: …';
const menu = (option2: string) => [
  '────────────────────────────────────────',
  '  What do you want to do?',
  '',
  '  ❯ 1. Stop and wait for limit to reset',
  `    2. ${option2}`,
  '    3. Switch to usage credits',
  '    4. Upgrade your plan',
  '',
  '  Enter to confirm · Esc to cancel',
  '',
].join('\n');
const notice = [
  '⏺ Automatic continue stopped after repeated usage limit hits · This task',
  '  will not resume on its own (/rate-limit-options to try again)',
  '',
  '✻ Sautéed for 18m 35s · done 3:39 AM',
].join('\n');
const composer = '────────\n❯ \n────────\n  ⏵⏵ auto mode on (shift+tab to cycle)';

describe('matchStallPattern', () => {
  it('recognizes the usage-limit menu under queued messages', () => {
    expect(matchStallPattern(`${queued}\n${queued}\n${menu('Wait here, then continue automatically shortly')}`))
      .toEqual({ name: 'usage_limit', variant: 'menu', resetsAt: null });
  });

  it('reads the reset time from the menu', () => {
    expect(matchStallPattern(`${notice}\n❯ /rate-limit-options\n${menu('Wait here, then continue automatically at 5am')}`))
      .toEqual({ name: 'usage_limit', variant: 'menu', resetsAt: '5am' });
  });

  it('recognizes the stopped notice once the menu is closed', () => {
    expect(matchStallPattern(`${notice}\n${composer}`)).toEqual({ name: 'usage_limit', variant: 'stopped', resetsAt: null });
  });

  it('reads the reset time and zone from a limit notice', () => {
    expect(matchStallPattern(`  ⎿  You've hit your session limit · resets 3:30pm (America/New_York)\n${composer}`))
      .toEqual({ name: 'usage_limit', variant: 'stopped', resetsAt: '3:30pm (America/New_York)' });
  });

  it('ignores an old notice that newer output follows', () => {
    expect(matchStallPattern(`${notice}\n⏺ Done. The brief is sent.\n${composer}`)).toBeNull();
  });

  it('ignores a menu that is only quoted on the screen', () => {
    expect(matchStallPattern(`⏺ The pane showed:\n${menu('Wait here')}\nThat is the incident.\n${composer}`)).toBeNull();
  });

  it('ignores prose about limits and other menus', () => {
    expect(matchStallPattern(`⏺ You've hit your limit of three luncheons, Mr. Patten.\n${composer}`)).toBeNull();
    expect(matchStallPattern('  Do you want to proceed?\n  ❯ 1. Yes\n    2. No\n  Enter to confirm · Esc to cancel')).toBeNull();
  });
});

describe('progressLines', () => {
  it('drops queued channel messages, blank lines and the idle footer hint', () => {
    expect(progressLines(`a\n\n${queued}\n   ~78k uncached · /clear to start fresh\nb  `)).toEqual(['a', 'b']);
  });
});
