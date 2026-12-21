/**
 * The host-lag monitor and the spans it names: one pasted log says when the
 * extension host stopped answering, for how long, and what ERD Studio was
 * doing then.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostLagLine, startHostLagMonitor, type HostBlock } from '../../src/services/hostLag';
import { setLogLevel, setLogSink, type Logger, type LogSink } from '../../src/services/logger';
import { formatBytes, formatMs, inSpanSync, resetSpans, spansDuring, startSpan, type SpanGroup } from '../../src/services/trace';

function capture(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const at = (level: string) => (message: string): void => { lines.push(`[${level}] ${message}`); };
  return { logger: { trace: at('trace'), debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }, lines };
}

const silentSink: LogSink = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

/** A monitor driven by hand: `tick()` fires its timer, `clock.at` and `clock.cpu` are the readings. */
function monitor(logger: Logger) {
  const clock = { at: 0, cpu: 0 };
  let fire: () => void = () => {};
  let cleared = false;
  const lag = startHostLagMonitor({
    logger,
    now: () => clock.at,
    cpuMs: () => clock.cpu,
    memory: () => '',
    setInterval: (fn) => { fire = fn; return {}; },
    clearInterval: () => { cleared = true; },
  });
  return { clock, lag, tick: () => fire(), cleared: () => cleared };
}

beforeEach(() => {
  resetSpans();
  setLogSink(silentSink);
  setLogLevel('info');
});

afterEach(() => {
  setLogSink(undefined);
  setLogLevel('trace');
});

describe('spans', () => {
  it('logs one line with steps and counts when it ends', () => {
    const { logger, lines } = capture();
    let t = 0;
    const span = startSpan(logger, 'Open sales.dbml', { level: 'info', trigger: 'user', now: () => t });
    span.step('read');
    t = 300;
    span.step('draw');
    span.count('table files read', 6);
    t = 420;
    expect(span.end()).toBe(420);
    expect(lines).toEqual(['[info] Open sales.dbml (user) in 420 ms: read 300 ms, draw 120 ms; 6 table files read']);
  });

  it('builds nothing below the level that shows, and says a slow one at info', () => {
    const { logger, lines } = capture();
    let t = 0;
    const quick = startSpan(logger, 'Tree render', { now: () => t });
    t = 40;
    quick.end();
    expect(lines).toEqual([]);
    const slow = startSpan(logger, 'Tree render', { now: () => t });
    t = 12_340;
    slow.end();
    expect(lines).toEqual(['[info] Tree render in 12.3 s']);
    setLogLevel('debug');
    const shown = startSpan(logger, 'Tree render', { now: () => t });
    shown.end();
    expect(lines[1]).toBe('[debug] Tree render in 0 ms');
  });

  it('ends once, and says failed when its work throws', () => {
    const { logger, lines } = capture();
    const span = startSpan(logger, 'Edit', { level: 'info' });
    span.end();
    span.end();
    expect(lines).toHaveLength(1);
    expect(() => inSpanSync(logger, 'Plan', () => { throw new Error('no'); }, { level: 'info' })).toThrow('no');
    expect(lines[1]).toMatch(/^\[info\] Plan failed in \d+ ms$/);
  });

  it('remembers what overlapped a stretch of time, open spans first', () => {
    const { logger } = capture();
    let t = 0;
    const before = startSpan(logger, 'before', { now: () => t });
    t = 10;
    before.end();
    t = 100;
    const during = startSpan(logger, 'during', { now: () => t });
    t = 150;
    during.end();
    const open = startSpan(logger, 'open', { now: () => t });
    open.step('parse');
    expect(spansDuring(90, 400, 400)).toEqual([
      { name: 'open', step: 'parse', ms: 250, open: true },
      { name: 'during', ms: 50, open: false },
    ]);
  });

  it('formats times and sizes', () => {
    expect([formatMs(812.4), formatMs(12_340)]).toEqual(['812 ms', '12.3 s']);
    expect([formatBytes(512), formatBytes(2150), formatBytes(3_053_619)]).toEqual(['512 B', '2.1 KB', '2.9 MB']);
  });
});

describe('the host-lag monitor', () => {
  it('stays silent while the timer fires on time', () => {
    const { logger, lines } = capture();
    const m = monitor(logger);
    for (let i = 1; i <= 20; i++) { m.clock.at = i * 250 + (i % 3) * 40; m.tick(); }
    expect(lines).toEqual([]);
    expect(m.lag.takeLongestBlock()).toBe(0);
  });

  it('names the span that held the host', () => {
    const { logger, lines } = capture();
    const m = monitor(logger);
    const span = startSpan(logger, 'Library read', { now: () => m.clock.at });
    span.step('relationships/bronze.dbml');
    m.clock.at = 28_650;
    m.clock.cpu = 28_100;
    m.tick();
    expect(lines).toEqual([
      '[warn] The extension host was blocked for 28.4 s (28.1 s of CPU). ' +
      'ERD Studio was doing: Library read [relationships/bronze.dbml] (28.6 s, still running).',
    ]);
    expect(m.lag.takeLongestBlock()).toBe(28_400);
    expect(m.lag.takeLongestBlock()).toBe(0);
  });

  it('says so when no ERD Studio work was running', () => {
    expect(hostLagLine(4200, 4100, [], 0)).toBe(
      'The extension host was blocked for 4200 ms (4100 ms of CPU). ' +
      'no ERD Studio work was running (another extension, or work ERD Studio does not time yet).',
    );
  });

  it('tells a host that never ran (sleep, a starved machine) from one that was busy', () => {
    expect(hostLagLine(600_000, 30, [], 0)).toMatch(
      /^The extension host did not run for 600\.0 s and used 30 ms of CPU in that time: the computer was asleep or too busy elsewhere/,
    );
  });

  it('writes at most one line in five seconds and counts the rest into the next', () => {
    const { logger, lines } = capture();
    const m = monitor(logger);
    const block = (ms: number): void => { m.clock.at += 250 + ms; m.clock.cpu += ms; m.tick(); };
    block(1500);
    block(1200);
    block(1300);
    expect(lines).toHaveLength(1);
    m.clock.at += 6000;
    m.tick();
    block(2000);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/2 shorter blocks since the last line\.$/);
  });

  it('says how much memory is in use', () => {
    expect(hostLagLine(2000, 1900, [], 0, 'extension host 3.1 GB (JavaScript heap 2.4 GB), 0.4 GB of 16.0 GB free on the computer')).toMatch(
      / Memory: extension host 3\.1 GB \(JavaScript heap 2\.4 GB\), 0\.4 GB of 16\.0 GB free on the computer\.$/,
    );
  });

  it('stops when disposed', () => {
    const m = monitor(capture().logger);
    m.lag.dispose();
    expect(m.cleared()).toBe(true);
  });
});

describe('what telemetry may count', () => {
  it('is told of every block in numbers only, quiet period or not', () => {
    const { logger } = capture();
    const blocks: unknown[] = [];
    const clock = { at: 0, cpu: 0 };
    let fire: () => void = () => {};
    startHostLagMonitor({
      logger, now: () => clock.at, cpuMs: () => clock.cpu,
      setInterval: (fn) => { fire = fn; return {}; }, clearInterval: () => {},
      onBlock: (block) => { blocks.push(block); },
    });
    const span = startSpan(logger, 'Open C:\repo\secret-name.dbml', { now: () => clock.at });
    clock.at = 3250; clock.cpu = 2900; fire();
    span.end();
    clock.at += 250; fire();
    clock.at += 250 + 65_000; clock.cpu += 40; fire();
    expect(blocks).toEqual([
      { gapMs: 3000, cpuMs: 2900, kind: 'busy', erdStudioWorking: true, heldBy: 'other' },
      { gapMs: 65_000, cpuMs: 40, kind: 'idle', erdStudioWorking: false },
    ]);
    expect(JSON.stringify(blocks)).not.toContain('secret-name');
  });
});

describe('which work held the host (#450)', () => {
  /** What one 6 s hold (the tick at 250 ms to the one at 6500 ms) is put down to, given the spans open during it. */
  function heldByOf(spans: Array<{ group?: SpanGroup; from: number; to: number }>): HostBlock['heldBy'] {
    resetSpans();
    const { logger } = capture();
    const clock = { at: 0, cpu: 0 };
    const blocks: HostBlock[] = [];
    let fire: () => void = () => {};
    startHostLagMonitor({
      logger, now: () => clock.at, cpuMs: () => clock.cpu, memory: () => '',
      setInterval: (fn) => { fire = fn; return {}; }, clearInterval: () => {}, onBlock: (b) => blocks.push(b),
    });
    clock.at = 250; fire();
    for (const { group, from, to } of spans) {
      let t = from;
      const span = startSpan(logger, 'C:/repo/secret.yml', { group, now: () => t });
      t = to;
      span.end();
    }
    clock.at = 6500; clock.cpu = 6000; fire();
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ gapMs: 6000, kind: 'busy', erdStudioWorking: spans.length > 0 });
    expect(JSON.stringify(blocks)).not.toContain('secret');
    return blocks[0].heldBy;
  }

  it('a span that only touched someone else\'s hold is unclear, never its holder', () => {
    expect(heldByOf([{ group: 'open', from: 260, to: 260 }])).toBe('unclear');
    // Long, but over before the hold: only what falls inside it counts.
    expect(heldByOf([{ group: 'edit', from: -9000, to: 300 }])).toBe('unclear');
  });

  it('nothing of ours: no group at all', () => {
    expect(heldByOf([])).toBeUndefined();
  });

  it('the most specific work covering half of the hold is named, not the handler around it', () => {
    expect(heldByOf([{ group: 'watcher', from: 260, to: 6500 }, { group: 'library', from: 400, to: 5000 }])).toBe('library');
    expect(heldByOf([{ group: 'watcher', from: 260, to: 6500 }, { group: 'library', from: 400, to: 900 }])).toBe('watcher');
    expect(heldByOf([{ from: 260, to: 6500 }])).toBe('other');
  });

  it('two pieces of one kind add up, overlaps counted once', () => {
    // #450's own case: the two reads of a selectors.yml check, neither half on its own.
    expect(heldByOf([{ group: 'selectors', from: 260, to: 2700 }, { group: 'selectors', from: 2700, to: 5200 }])).toBe('selectors');
    expect(heldByOf([{ group: 'selectors', from: 260, to: 2700 }, { group: 'selectors', from: 260, to: 2700 }])).toBe('unclear');
  });

  it('several kinds that only together cover half: the largest', () => {
    expect(heldByOf([{ group: 'manifest', from: 260, to: 2000 }, { group: 'dbtYml', from: 2000, to: 4500 }])).toBe('dbtYml');
  });
});

describe('work that is usually instant', () => {
  it('timedSync says nothing when quick, and is remembered and logged when slow', async () => {
    const { timedSync, took } = await import('../../src/services/trace');
    const { logger, lines } = capture();
    setLogLevel('debug');
    expect(timedSync(logger, 'library', 'Quick', () => 7)).toBe(7);
    expect(lines).toEqual([]);
    const until = Date.now() + 130;
    timedSync(logger, 'library', 'Parsed big.dbml', () => { while (Date.now() < until) { /* busy */ } return 3; }, (n) => `${n} Refs`);
    expect(lines[0]).toMatch(/^\[debug\] Parsed big\.dbml in \d+ ms in the extension host: 3 Refs$/);
    expect(spansDuring(0, performance.now()).map((s) => s.name)).toEqual(['Parsed big.dbml']);
    took(logger, 'sidePanel', Date.now() - 2500, () => 'Listed 2202 rows');
    expect(lines[1]).toMatch(/^\[info\] Listed 2202 rows in 25\d\d ms$/);
    setLogLevel('info');
    took(logger, 'sidePanel', Date.now() - 5, () => { throw new Error('never built'); });
    expect(lines).toHaveLength(2);
  });
});
