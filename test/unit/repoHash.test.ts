import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';

import { hashRepoName, remoteOf, repoHashOf, repoNameOf } from '../../src/services/repoHash';
import { buildHeartbeat, emptyCounters, MAX_REPOS, nextDay, recordRepo, type DailyCounters, type HeartbeatBody } from '../../src/services/telemetryPayload';
import { TelemetryService, telemetry } from '../../src/services/telemetryService';

describe('repoNameOf', () => {
  it.each([
    ['https://github.com/Acme/Analytics.git', 'acme/analytics'],
    ['https://github.com/acme/analytics/', 'acme/analytics'],
    ['https://jane:s3cret@github.com/acme/analytics', 'acme/analytics'],
    ['git@github.com:acme/analytics.git', 'acme/analytics'],
    ['git@github-work:acme/analytics.git', 'acme/analytics'],
    ['ssh://git@github.com:22/acme/analytics.git', 'acme/analytics'],
    ['https://gitlab.com/acme/data/dbt.git', 'acme/data/dbt'],
    ['https://acme@dev.azure.com/acme/Data%20Platform/_git/dbt', 'acme/data platform/dbt'],
    ['git@ssh.dev.azure.com:v3/acme/Data%20Platform/dbt', 'acme/data platform/dbt'],
    ['https://acme.visualstudio.com/DefaultCollection/Data%20Platform/_git/dbt', 'acme/data platform/dbt'],
    ['https://dev.azure.com/acme/_git/dbt', 'acme/dbt/dbt'],
    ['https://git.acme.com/scm/data/dbt.git', 'data/dbt'],
    ['ssh://git@git.acme.com:7999/data/dbt.git', 'data/dbt'],
  ])('%s', (url, name) => expect(repoNameOf(url)).toBe(name));

  it.each(['', '/srv/git/analytics.git', '../analytics', 'C:\\repos\\analytics', 'C:/repos/analytics', 'file:///srv/git/acme/analytics.git', 'https://github.com/analytics'])(
    'names no hosted repository: %s',
    (url) => expect(repoNameOf(url)).toBeUndefined(),
  );
});

describe('remoteOf', () => {
  it('prefers origin, whatever the order', () => {
    expect(remoteOf('[remote "upstream"]\n\turl = a:b/c\n[remote "origin"]\n\tfetch = x\n\turl = "d:e/f"\n[branch "main"]\n\tremote = origin\n')).toBe('d:e/f');
  });
  it('takes the only remote when there is no origin, and none of several', () => {
    expect(remoteOf('[core]\n\tbare = false\n[remote "work"]\n\turl = a:b/c\n')).toBe('a:b/c');
    expect(remoteOf('[remote "x"]\nurl = a:b/c\n[remote "y"]\nurl = a:b/d\n')).toBeUndefined();
    expect(remoteOf('[core]\n\tbare = false\n')).toBeUndefined();
  });
});

describe('in a project', () => {
  const mock = vscode as unknown as {
    _resetMockConfiguration: () => void;
    _setMockTelemetryEnabled: (enabled: boolean) => void;
    createMockExtensionContext: (options: { storageRoot: string; extensionRoot: string; packageJSON?: unknown }) => vscode.ExtensionContext;
  };
  let root: string;
  let service: TelemetryService | undefined;

  function repo(name: string, url?: string): string {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.erd-studio/gold/diagrams'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git/config'), url ? `[remote "origin"]\n\turl = ${url}\n` : '[core]\n');
    return path.join(dir, '.erd-studio/gold/diagrams/finance.dbml');
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-repo-hash-'));
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T10:00:00Z'));
    mock._resetMockConfiguration();
    mock._setMockTelemetryEnabled(true);
  });

  afterEach(() => {
    service?.dispose();
    service = undefined;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    mock._setMockTelemetryEnabled(true);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('two people with different clones of one repository get one hash', () => {
    const https = repoHashOf(repo('jane', 'https://github.com/acme/analytics.git'));
    expect(https).toMatch(/^[0-9a-f]{16}$/);
    expect(repoHashOf(repo('sam', 'git@github.com:acme/analytics.git'))).toBe(https);
    expect(repoHashOf(repo('other', 'git@github.com:globex/analytics.git'))).not.toBe(https);
  });

  it('follows a linked worktree to the main repository', () => {
    const main = repoHashOf(repo('main', 'git@github.com:acme/analytics.git'));
    const gitDir = path.join(root, 'main/.git/worktrees/wt');
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    fs.mkdirSync(path.join(root, 'wt'));
    fs.writeFileSync(path.join(root, 'wt/.git'), `gitdir: ${gitDir}\n`);
    expect(repoHashOf(path.join(root, 'wt/x.dbml'))).toBe(main);
  });

  it('is undefined without a remote, and for our own samples', () => {
    expect(repoHashOf(repo('local'))).toBeUndefined();
    expect(repoHashOf(repo('sample', 'https://github.com/liam-machine/erd-studio-sample.git'))).toBeUndefined();
  });

  function start(): vscode.ExtensionContext {
    const context = mock.createMockExtensionContext({ storageRoot: root, extensionRoot: root, packageJSON: { version: '2.0.30' } });
    service = new TelemetryService(context);
    service.start();
    return context;
  }

  it('sends the hash of a repository a diagram was opened in, and nothing that names it', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const uri = vscode.Uri.file(repo('jane', 'https://github.com/acme/analytics.git')).toString();
    start();
    telemetry.activation('project_found', true, 1);
    telemetry.diagramUsed(uri, 'open');
    telemetry.diagramUsed(uri, 'open');
    vi.setSystemTime(new Date('2026-12-29T01:00:00Z'));
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    const text = fetchMock.mock.calls.at(-1)![1].body as string;
    expect((JSON.parse(text) as HeartbeatBody).repos).toEqual([hashRepoName('acme/analytics')]);
    for (const word of ['acme', 'analytics', 'jane', 'github', 'finance']) expect(text).not.toContain(word);
  });

  it('an edit alone notes no repository, and nothing is noted while telemetry is off', () => {
    const uri = vscode.Uri.file(repo('jane', 'https://github.com/acme/analytics.git')).toString();
    const context = start();
    const repos = (): unknown => context.globalState.get<DailyCounters>('erdStudio.telemetry.counters')?.repos;
    telemetry.diagramUsed(uri, 'edit');
    expect(repos()).toBeUndefined();
    mock._setMockTelemetryEnabled(false);
    telemetry.diagramUsed(uri, 'open');
    expect(repos()).toBeUndefined();
  });
});

describe('the heartbeat', () => {
  const ENV = { installId: 'x', extVersion: '2.0.30', vscodeVersion: '1.95.0', platform: 'linux', firstSeenDay: '2026-12-01' } as unknown as Parameters<typeof buildHeartbeat>[1];

  it('lists each repository once, to the cap, and starts again the next day', () => {
    let s = emptyCounters('2026-12-28');
    for (let i = 0; i < MAX_REPOS + 2; i++) s = recordRepo(recordRepo(s, hashRepoName(`acme/${i}`)), hashRepoName(`acme/${i}`));
    expect(buildHeartbeat(s, ENV).repos).toHaveLength(MAX_REPOS);
    expect(nextDay(s, '2026-12-29').repos).toBeUndefined();
  });

  it('never sends anything but a hash, and omits the field when there is none', () => {
    const s = { ...emptyCounters('2026-12-28'), repos: ['acme/analytics', 7] } as unknown as DailyCounters;
    expect('repos' in buildHeartbeat(s, ENV)).toBe(false);
    expect(recordRepo(emptyCounters('2026-12-28'), 'acme/analytics').repos).toBeUndefined();
  });

  it('is described in telemetry.json', () => {
    const fields = JSON.parse(fs.readFileSync(path.join(__dirname, '../../telemetry.json'), 'utf8')).events['liamwynne.erd-studio/heartbeat'] as Record<string, { comment: string }>;
    expect(fields.repos.comment).toMatch(/hashes/);
  });
});
