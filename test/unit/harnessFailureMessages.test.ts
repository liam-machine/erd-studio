/**
 * #388: an AI helper install or update that fails is said in plain words,
 * with whose problem it is and a button for the next step. Never the raw
 * error, never an internal target id, never an absolute path.
 */

import * as path from 'path';

import { describe, expect, it } from 'vitest';

import {
  INSTALL_HELPERS_TITLE,
  UPDATE_HELPERS_TITLE,
  harnessFailureNotice,
  harnessLabel,
  launcherFailureNotice,
  setupCrashNotice,
  type HarnessAttempt,
} from '../../src/services/harnessFailureMessages';
import { HARNESS_TARGETS } from '../../src/services/harnessService';

const root = path.join(path.sep, 'work', 'shop');
const at = (...parts: string[]) => path.join(root, ...parts);
const label = (id: string) => HARNESS_TARGETS.find((t) => t.id === id)!.label;
const update = { workspaceRoot: root, verb: 'update' as const, title: UPDATE_HELPERS_TITLE };
const install = { workspaceRoot: root, verb: 'install' as const, title: INSTALL_HELPERS_TITLE };

const refused = (id: string, failedPath: string, extra: Partial<HarnessAttempt> = {}): HarnessAttempt => ({
  label: label(id), ok: false, errno: 'EACCES', error: `EACCES: permission denied, open '${failedPath}'`, failedPath, ...extra,
});
const ok = (id: string): HarnessAttempt => ({ label: label(id), ok: true });

/** What no message may show: Node's text, an errno, a target id followed by a colon, an absolute path. */
function expectNoRawText(message: string): void {
  expect(message).not.toMatch(/EACCES|ENOSPC|permission denied|no space left|Cannot read/);
  expect(message).not.toMatch(/\b(?:claude|agents|copilot|gemini|codex):/);
  expect(message).not.toContain(root);
}

describe('harnessLabel', () => {
  it('names each assistant as the picker does, without its icon or the list after a dash', () => {
    expect(HARNESS_TARGETS.map((t) => harnessLabel(t.label))).toEqual([
      'Claude Code', 'Agent Skills', 'GitHub Copilot', 'Google Gemini', 'OpenAI Codex',
    ]);
  });
});

describe('harnessFailureNotice', () => {
  it('says nothing when every install worked', () => {
    expect(harnessFailureNotice([ok('claude'), ok('copilot')], update)).toBeUndefined();
  });

  it('a folder the user may not write: names it project-relative, offers Show Folder and Try Again', () => {
    const notice = harnessFailureNotice([refused('claude', at('.claude', 'skills', 'erd-studio-setup', 'SKILL.md'))], update)!;
    expect(notice.message).toBe(
      "ERD Studio isn't allowed to write to .claude/skills/erd-studio-setup/, so the Claude Code helper files were not updated. " +
        'Make sure you can write to that folder and the files in it, then try again.',
    );
    expect(notice.buttons).toEqual(['Show Folder', 'Try Again']);
    expect(notice.folder).toBe(at('.claude', 'skills', 'erd-studio-setup'));
    expect(notice.feedback).toBeUndefined();
    expectNoRawText(notice.message);
  });

  it('a target left part-updated says so, and that Try Again finishes it', () => {
    const notice = harnessFailureNotice(
      [refused('claude', at('.claude', 'skills', 'erd-studio-setup', 'SKILL.md'), { partial: true })],
      update,
    )!;
    expect(notice.message).toBe(
      "ERD Studio isn't allowed to write to .claude/skills/erd-studio-setup/, so only some of the Claude Code helper files were updated. " +
        'Make sure you can write to that folder and the files in it, then click Try Again to update the rest.',
    );
  });

  it('a folder that could not be made names the folder it was to be made in', () => {
    const notice = harnessFailureNotice(
      [refused('claude', at('.claude', 'skills', 'erd-studio-setup'), { error: "EACCES: permission denied, mkdir '…'" })],
      update,
    )!;
    expect(notice.message).toContain("isn't allowed to write to .claude/skills/,");
    expect(notice.folder).toBe(at('.claude', 'skills'));
  });

  it('Codex writes AGENTS.md at the top of the project: that is "the project folder", not its name', () => {
    const notice = harnessFailureNotice([refused('codex', at('AGENTS.md'))], update)!;
    expect(notice.message).toMatch(/^ERD Studio isn't allowed to write to the project folder, so the OpenAI Codex helper files were not updated\./);
    expect(notice.folder).toBe(root);
  });

  it('an error that named no path falls back to the folder of the target\'s main file', () => {
    const notice = harnessFailureNotice(
      [{ label: label('copilot'), ok: false, errno: 'EPERM', error: 'EPERM: operation not permitted', filePath: at('.github', 'instructions', 'erd-studio.instructions.md') }],
      install,
    )!;
    expect(notice.message).toContain("isn't allowed to write to .github/instructions/, so the GitHub Copilot helper files were not installed.");
    expect(notice.buttons).toEqual(['Show Folder', 'Try Again']);
  });

  it('a file another program holds open (EBUSY, on Windows) is the user\'s to close, not a report to send', () => {
    const notice = harnessFailureNotice(
      [{ label: label('claude'), ok: false, errno: 'EBUSY', error: 'EBUSY: resource busy or locked', failedPath: at('.claude', 'skills', 'erd-studio', 'SKILL.md') }],
      update,
    )!;
    expect(notice.message).toBe('Another program has a file in .claude/skills/erd-studio/ open, so the Claude Code helper files were not updated. Close it, then try again.');
    expect(notice.buttons).toEqual(['Show Folder', 'Try Again']);
  });

  it('a full disk says so, and offers only Try Again', () => {
    const notice = harnessFailureNotice(
      [{ label: label('claude'), ok: false, errno: 'ENOSPC', error: "ENOSPC: no space left on device, write", failedPath: at('.claude', 'skills', 'erd-studio', 'DBML.md') }],
      update,
    )!;
    expect(notice.message).toBe('The disk is full, so the Claude Code helper files were not updated. Free up some space, then try again.');
    expect(notice.buttons).toEqual(['Try Again']);
    expect(notice.folder).toBeUndefined();
    expectNoRawText(notice.message);
  });

  it('anything else is ERD Studio\'s: Send Feedback carries the raw error, redacted; the toast never shows it', () => {
    const notice = harnessFailureNotice(
      [{ label: label('claude'), ok: false, error: `Cannot read properties of undefined (reading 'x') at ${at('.claude')}`, filePath: at('.claude', 'skills', 'erd-studio', 'SKILL.md') }],
      update,
    )!;
    expect(notice.message).toBe(
      'Updating the AI helper files hit a problem in ERD Studio while writing the Claude Code helper files, so they were not updated. ' +
        "This isn't something you did. Please send us a report.",
    );
    expect(notice.buttons).toEqual(['Send Feedback', 'Try Again']);
    expect(notice.feedback?.title).toBe('Updating the AI helper files failed');
    expect(notice.feedback?.description).toContain('Cannot read properties of undefined');
    expect(notice.feedback?.description).not.toContain(root);
    expectNoRawText(notice.message);
  });

  it('a mix: one sentence for what failed, one naming what was updated', () => {
    const notice = harnessFailureNotice(
      [refused('claude', at('.claude', 'skills', 'erd-studio-setup', 'SKILL.md'), { partial: true }), ok('copilot'), ok('gemini')],
      update,
    )!;
    expect(notice.message).toBe(
      "ERD Studio isn't allowed to write to .claude/skills/erd-studio-setup/, so only some of the Claude Code helper files were updated. " +
        'Make sure you can write to that folder and the files in it, then click Try Again to update the rest. ' +
        'The GitHub Copilot and Google Gemini helper files were updated.',
    );
    expect(notice.buttons).toEqual(['Show Folder', 'Try Again']);
  });

  it('a mix of causes offers every button that applies: Show Folder, Send Feedback, then Try Again', () => {
    const notice = harnessFailureNotice(
      [
        refused('claude', at('.claude', 'skills', 'erd-studio', 'SKILL.md')),
        { label: label('agents'), ok: false, error: 'boom' },
        ok('copilot'),
      ],
      install,
    )!;
    expect(notice.message).toBe(
      "ERD Studio isn't allowed to write to .claude/skills/erd-studio/, so the Claude Code helper files were not installed. " +
        'Make sure you can write to that folder and the files in it, then try again. ' +
        'Installing the AI helper files hit a problem in ERD Studio while writing the Agent Skills helper files, so they were not installed. ' +
        "This isn't something you did. Please send us a report. " +
        'The GitHub Copilot helper files were installed.',
    );
    expect(notice.buttons).toEqual(['Show Folder', 'Send Feedback', 'Try Again']);
  });

  it('two full-disk failures share one sentence', () => {
    const full = (id: string, partial: boolean): HarnessAttempt => ({ label: label(id), ok: false, errno: 'ENOSPC', error: 'ENOSPC', partial });
    expect(harnessFailureNotice([full('claude', true), full('gemini', false)], update)!.message).toBe(
      'The disk is full, so only some of the Claude Code helper files were updated and the Google Gemini helper files were not updated. ' +
        'Free up some space, then click Try Again to update the rest.',
    );
  });
});

describe('launcherFailureNotice (#415): the checking tool could not be installed', () => {
  const home = path.join(path.sep, 'home', 'sam');
  const launcherRoot = path.join(home, '.erd-studio-cli');
  const ctx = { launcherRoot, shownRoot: '~/.erd-studio-cli' };
  const guide = 'The setup guide was installed, and your assistant can still check your data model through the canvas, just less exactly.';

  it('a folder the user may not write is named as ~/.erd-studio-cli, with Show Folder and Try Again', () => {
    const failedPath = path.join(launcherRoot, 'lib', 'cli.js.tmp-1');
    const notice = launcherFailureNotice({ errno: 'EACCES', failedPath, error: `EACCES: permission denied, open '${failedPath}'` }, ctx);
    expect(notice.message).toBe(
      "ERD Studio isn't allowed to write to ~/.erd-studio-cli, so the checking tool was not installed. " +
        `Make sure you can write to that folder and the files in it, then try again. ${guide}`,
    );
    expect(notice.buttons).toEqual(['Show Folder', 'Try Again']);
    expect(notice.folder).toBe(launcherRoot);
    expect(notice.feedback).toBeUndefined();
    expectNoRawText(notice.message);
    expect(notice.message).not.toContain(home);
  });

  it('the home folder refusing to hold ~/.erd-studio-cli, or an errno only in the text, is the same refusal', () => {
    expect(launcherFailureNotice({ errno: 'EACCES', failedPath: home }, ctx).buttons).toEqual(['Show Folder', 'Try Again']);
    expect(launcherFailureNotice({ error: "EPERM: operation not permitted, rename 'x'" }, ctx).buttons).toEqual(['Show Folder', 'Try Again']);
  });

  it("a refusal to read the extension's own files is ours, not the user's folder", () => {
    const notice = launcherFailureNotice(
      { errno: 'EACCES', failedPath: path.join(path.sep, 'ext', 'dist', 'cli.js'), error: "EACCES: permission denied, open '/ext/dist/cli.js'" },
      ctx,
    );
    expect(notice.buttons).toEqual(['Send Feedback', 'Try Again']);
    expect(notice.folder).toBeUndefined();
  });

  it('a full disk says so, with Try Again', () => {
    const notice = launcherFailureNotice({ errno: 'ENOSPC', error: 'ENOSPC: no space left on device, write' }, ctx);
    expect(notice.message).toBe(`The disk is full, so the checking tool was not installed. Free up some space, then try again. ${guide}`);
    expect(notice.buttons).toEqual(['Try Again']);
  });

  it("anything else is ERD Studio's: Send Feedback with the raw error in the report, redacted, and never in the message", () => {
    const notice = launcherFailureNotice({ error: `Cannot read properties of undefined (reading 'x') at ${launcherRoot}` }, ctx);
    expect(notice.message).toBe(
      'Set Up My AI Helper hit a problem in ERD Studio while installing the checking tool, so it was not installed. ' +
        `This isn't something you did. Please send us a report. ${guide}`,
    );
    expect(notice.buttons).toEqual(['Send Feedback', 'Try Again']);
    expect(notice.feedback?.description).toContain("Cannot read properties of undefined (reading 'x')");
    expect(notice.feedback?.description).not.toContain(home);
    expectNoRawText(notice.message);
  });
});

describe('setupCrashNotice (#415): Set Up failed in ERD Studio', () => {
  it('says whose problem it is, never the error, with Send Feedback and Try Again', () => {
    const notice = setupCrashNotice(new Error(`Cannot read properties of undefined (reading 'status') in ${root}`));
    expect(notice.message).toBe(
      'Set Up My AI Helper hit a problem in ERD Studio while setting up your AI helper, so the setup may not have finished. ' +
        "This isn't something you did. Please send us a report.",
    );
    expect(notice.buttons).toEqual(['Send Feedback', 'Try Again']);
    expect(notice.feedback?.description).toContain("Cannot read properties of undefined (reading 'status')");
    expect(notice.feedback?.description).not.toContain(root);
    expectNoRawText(notice.message);
  });
});
