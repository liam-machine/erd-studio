/**
 * `doctor` on a project with tens of thousands of Refs spends tens of
 * seconds in the parser check. In its human-readable mode it says what it is
 * doing, once, on stderr (`erd-studio: checking 31,308 relationships…`);
 * stdout is unchanged, and `--json` and `--quiet` print nothing extra. The
 * compile is stubbed here to report a large count (a real 31,000-Ref project
 * takes a minute).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const FIXTURE = path.resolve(__dirname, '..', 'fixtures', 'dbml-native');
const cleanEnv: NodeJS.ProcessEnv = { PATH: '' };

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-doctor-progress-'));
  fs.cpSync(FIXTURE, path.join(tmp, 'project'), { recursive: true });
});

afterEach(() => {
  vi.doUnmock('../../src/services/dbmlFileCompile');
  vi.resetModules();
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** doctor's stdout and stderr, with the compile reporting `refs` Refs (the real one runs too). */
async function run(args: string[], refs: number | null): Promise<{ out: string; err: string }> {
  vi.resetModules();
  if (refs !== null) {
    vi.doMock('../../src/services/dbmlFileCompile', async (importOriginal) => {
      const real = await importOriginal<typeof import('../../src/services/dbmlFileCompile')>();
      return {
        ...real,
        compileDbmlFilesSeparately: (...a: Parameters<typeof real.compileDbmlFilesSeparately>) => {
          a[4]?.onChecking?.({ refs });
          return real.compileDbmlFilesSeparately(a[0], a[1], a[2], a[3]);
        },
      };
    });
  }
  const { main } = await import('../../src/cli/index');
  let out = '';
  let err = '';
  const code = await main(['doctor', '--project', path.join(tmp, 'project'), '--no-dbt', ...args], {
    stdout: { write: (s: string) => { out += s; } },
    stderr: { write: (s: string) => { err += s; } },
    cwd: tmp,
    env: cleanEnv,
  });
  expect(code).toBe(0);
  return { out, err };
}

describe('doctor says what it is doing during a long parser check', () => {
  it('one line on stderr in the human-readable mode; stdout as without it', async () => {
    const quietCheck = await run([], null);
    const longCheck = await run([], 31_308);
    expect(longCheck.err).toBe('erd-studio: checking 31,308 relationships…\n');
    expect(longCheck.out).toBe(quietCheck.out);
    expect(quietCheck.err).toBe('');
  });

  it('nothing in --json or --quiet', async () => {
    const json = await run(['--json'], 31_308);
    expect(json.err).toBe('');
    expect(() => JSON.parse(json.out)).not.toThrow();
    const quiet = await run(['--quiet'], 31_308);
    expect(quiet.err).toBe('');
    expect(quiet.out).toBe('');
  });

  it('nothing for a check that is quick (under 5,000 Refs)', async () => {
    expect((await run([], 4_999)).err).toBe('');
    expect((await run([], 5_000)).err).toBe('erd-studio: checking 5,000 relationships…\n');
  });
});
