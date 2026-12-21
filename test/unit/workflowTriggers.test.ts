/**
 * GitHub blocks `pull_request_target` by default in public repositories (since 2 December 2026):
 * a workflow that uses it fails at startup, with no job and no log, so nothing else notices.
 */
import { readdirSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const DIR = resolve(__dirname, '../../.github/workflows');
const triggersOf = (file: string): unknown =>
  (parse(readFileSync(resolve(DIR, file), 'utf8')) as { on: unknown }).on;

describe('workflow triggers', () => {
  const files = readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f));

  it.each(files)('%s does not use pull_request_target', (file) => {
    const on = triggersOf(file);
    const events = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on as object);
    expect(events).not.toContain('pull_request_target');
  });

  it('closes issues on a push to develop', () => {
    expect(triggersOf('close-on-develop-merge.yml')).toEqual({ push: { branches: ['develop'] } });
  });
});
