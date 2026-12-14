/**
 * #388 on a real file system: an AI helper update that cannot write its
 * files. The install keeps the path that was refused and whether it had
 * already rewritten some of the target's files, so the message can name the
 * folder and say the target is part-updated. Try Again installs only the
 * targets that failed. Usage telemetry is what it was.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';

import { runHarnessInstalls } from '../../src/extension';
import { runSetupAiHelper } from '../../src/providers/GettingStartedPanel';
import { UPDATE_HELPERS_TITLE, harnessAttempt, harnessFailureNotice } from '../../src/services/harnessFailureMessages';
import { HARNESS_TARGETS, HARNESS_VERSION, HarnessService, type HarnessTarget } from '../../src/services/harnessService';
import { telemetry } from '../../src/services/telemetryService';

const CLAUDE = HARNESS_TARGETS.find((t) => t.id === 'claude')!;
const COPILOT = HARNESS_TARGETS.find((t) => t.id === 'copilot')!;
const CURRENT = `<!-- erd-studio-harness: ${HARNESS_VERSION} -->`;
// A read-only folder refuses the write only for a non-root user on a POSIX file system.
const cannotLock = process.platform === 'win32' || process.getuid?.() === 0;

let root: string;
const svc = new HarnessService('.erd-studio');

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

/** A folder (and its files) the user may not write, as on a read-only checkout or files owned by another account. */
function lock(rel: string): void {
  const dir = path.join(root, rel);
  for (const f of walk(dir)) fs.chmodSync(f, 0o444);
  fs.chmodSync(dir, 0o555);
}
function unlock(rel: string): void {
  const dir = path.join(root, rel);
  if (!fs.existsSync(dir)) return;
  fs.chmodSync(dir, 0o755);
  for (const f of walk(dir)) fs.chmodSync(f, 0o644);
}

/** The Claude Code files from an older ERD Studio: what Update All is offered for. */
function installOlder(): void {
  svc.install(root, CLAUDE, true);
  for (const f of walk(path.join(root, '.claude', 'skills'))) {
    fs.writeFileSync(f, fs.readFileSync(f, 'utf-8').split(CURRENT).join('<!-- erd-studio-harness: 17 -->'));
  }
  expect(svc.detectStale(root).map((t) => t.id)).toEqual(['claude']);
}

/** Lets a toast's `.then` and the button's action run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-388-'));
});

afterEach(() => {
  unlock(path.join('.claude', 'skills', 'erd-studio-setup'));
  unlock(path.join('.claude', 'skills', 'erd-studio'));
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe.skipIf(cannotLock)('#388: an AI helper update that cannot write its files', () => {
  it('keeps the refused path and that the target is part-updated; the message names the folder, not the raw error', () => {
    installOlder();
    lock(path.join('.claude', 'skills', 'erd-studio-setup'));
    const result = svc.install(root, CLAUDE, true);

    expect(result.success).toBe(false);
    expect(result.errno).toBe('EACCES');
    expect(result.failedPath).toBe(path.join(root, '.claude', 'skills', 'erd-studio-setup', 'SKILL.md'));
    // SKILL.md, its companions and the hook were rewritten before the setup folder refused the write.
    expect(result.partial).toBe(true);
    // `filesWritten` still means a finished install.
    expect(result.filesWritten).toBeUndefined();

    const notice = harnessFailureNotice([harnessAttempt(result)], { workspaceRoot: root, verb: 'update', title: UPDATE_HELPERS_TITLE })!;
    expect(notice.message).toBe(
      "ERD Studio isn't allowed to write to .claude/skills/erd-studio-setup/, so only some of the Claude Code helper files were updated. " +
        'Make sure you can write to that folder and the files in it, then click Try Again to update the rest.',
    );
    expect(notice.message).not.toMatch(/EACCES|permission denied|claude:/);
    expect(notice.message).not.toContain(root);
    expect(notice.buttons).toEqual(['Show Folder', 'Try Again']);
  });

  it('a folder that cannot be made names the folder that refused it, not the path it was asked to make', () => {
    // Copilot's file goes in .github/instructions/: a read-only .github/ refuses the recursive mkdir.
    fs.mkdirSync(path.join(root, '.github'));
    fs.chmodSync(path.join(root, '.github'), 0o555);
    try {
      const result = svc.install(root, COPILOT, true);
      expect(result.success).toBe(false);
      expect(result.failedPath).toBe(path.join(root, '.github', 'instructions'));
      const notice = harnessFailureNotice([harnessAttempt(result)], { workspaceRoot: root, verb: 'install', title: UPDATE_HELPERS_TITLE })!;
      expect(notice.message).toMatch(/^ERD Studio isn't allowed to write to \.github\/, so the GitHub Copilot helper files were not installed\./);
      expect(notice.folder).toBe(path.join(root, '.github'));
    } finally {
      fs.chmodSync(path.join(root, '.github'), 0o755);
    }
  });

  it('a read-only main file fails before anything is written: "were not updated"', () => {
    installOlder();
    fs.chmodSync(path.join(root, '.claude', 'skills', 'erd-studio', 'SKILL.md'), 0o444);
    const result = svc.install(root, CLAUDE, true);
    expect(result.success).toBe(false);
    expect(result.partial).toBe(false);
    const notice = harnessFailureNotice([harnessAttempt(result)], { workspaceRoot: root, verb: 'update', title: UPDATE_HELPERS_TITLE })!;
    expect(notice.message).toMatch(/^ERD Studio isn't allowed to write to \.claude\/skills\/erd-studio\/, so the Claude Code helper files were not updated\./);
  });

  it('Try Again installs only the target that failed, with the same install, and finishes it; telemetry is unchanged', async () => {
    installOlder();
    lock(path.join('.claude', 'skills', 'erd-studio-setup'));
    const errorSpy = vi.spyOn(telemetry, 'error');
    const featureSpy = vi.spyOn(telemetry, 'feature');
    const shown = vi.spyOn(vscode.window, 'showErrorMessage').mockImplementationOnce(async (_message: string) => {
      // The user makes the folder writable, then presses Try Again.
      unlock(path.join('.claude', 'skills', 'erd-studio-setup'));
      return 'Try Again' as never;
    });
    const installed: string[] = [];
    const install = (target: HarnessTarget) => {
      installed.push(target.id);
      return svc.install(root, target, true);
    };
    const onSuccess = vi.fn();

    runHarnessInstalls([CLAUDE, COPILOT], install, { workspaceRoot: root, verb: 'update', title: UPDATE_HELPERS_TITLE }, onSuccess);

    // The first run: Copilot worked, Claude Code did not.
    expect(shown).toHaveBeenCalledTimes(1);
    const [message, ...buttons] = shown.mock.calls[0] as unknown as string[];
    expect(message).toContain('only some of the Claude Code helper files were updated');
    expect(message).toContain('The GitHub Copilot helper files were updated.');
    expect(buttons).toEqual(['Show Folder', 'Try Again']);
    // Exactly the keys `recordHarnessInstalls` recorded before #388: nothing for the toast itself.
    expect(errorSpy.mock.calls.map((c) => c[0])).toEqual(['harnessInstallFailed', 'harnessInstallFailedClaude', 'harnessUpdateFailed']);
    expect(featureSpy.mock.calls.map((c) => c[0])).toEqual(['writeFailedPermission', 'harnessInstallCopilot']);

    await settle();
    await settle();

    expect(installed).toEqual(['claude', 'copilot', 'claude']);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess.mock.calls[0][0].map((r: { target: HarnessTarget }) => r.target.id)).toEqual(['claude']);
    // The setup guide is there now, not just "up to date" by staleness.
    expect(svc.harnessStatus(root).claude).toMatchObject({ schemaSkill: 'current', setupSkill: 'current' });
  });

  it('Set Up My AI Helper says it the same way, with Show Folder and Try Again for its toast', async () => {
    installOlder();
    lock(path.join('.claude', 'skills', 'erd-studio-setup'));
    const launcher = vi.fn(async () => { throw new Error('the launcher must not run after a failed install'); });
    const outcome = await runSetupAiHelper({
      root,
      harness: svc,
      assistants: ['claude'],
      launcher: { install: launcher },
      launcherOptions: { homeDir: os.tmpdir() } as never,
      confirmReplace: async () => undefined,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toBe(
      "ERD Studio isn't allowed to write to .claude/skills/erd-studio-setup/, so only some of the Claude Code helper files were installed. " +
        'Make sure you can write to that folder and the files in it, then click Try Again to install the rest.',
    );
    expect(outcome.failure).toEqual({ buttons: ['Show Folder', 'Try Again'], folder: path.join(root, '.claude', 'skills', 'erd-studio-setup') });
    expect(launcher).not.toHaveBeenCalled();
  });
});
