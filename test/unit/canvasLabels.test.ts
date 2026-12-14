/**
 * #409 — a message names a canvas control by the label the canvas shows.
 * The draft's Not drawn line said "Add Existing Model" for a year after the
 * control became Add Existing Tables. Now one constant (`src/types/canvasLabels.ts`)
 * feeds both the canvas and every message, and this fails if anything spells
 * the label (or the old name) out again in code.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

import { ADD_EXISTING_TABLES_LABEL, ADD_EXISTING_TABLES_PATH, ADD_MENU_LABEL } from '../../src/types/canvasLabels';

const ROOT = path.resolve(__dirname, '../..');

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return sourceFiles(rel);
    return /\.(ts|tsx)$/.test(e.name) ? [rel] : [];
  });
}

/** A file's code with its comments taken out (a comment may name the dialog in passing). */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/([^:'"`])\/\/.*$/gm, '$1');
}

/** `SCHEMA_CONTENT` is documentation for an AI assistant, versioned by HARNESS_VERSION: not a message (see the PR for #409). */
const NOT_A_MESSAGE = new Set(['src/services/harnessService.ts']);

describe('the Add Existing Tables label (#409)', () => {
  const files = [...sourceFiles('src'), ...sourceFiles('webview')].filter((f) => f !== 'src/types/canvasLabels.ts' && !NOT_A_MESSAGE.has(f));

  it('is spelled out only in canvasLabels.ts: the canvas and every message read the constant', () => {
    const spelled = files.filter((f) => code(fs.readFileSync(path.join(ROOT, f), 'utf-8')).includes(ADD_EXISTING_TABLES_LABEL));
    expect(spelled).toEqual([]);
  });

  it('no code names the old "Add Existing Model" control', () => {
    const stale = files.filter((f) => code(fs.readFileSync(path.join(ROOT, f), 'utf-8')).includes('Add Existing Model'));
    expect(stale).toEqual([]);
  });

  it('the canvas shows it: the toolbar menu, the empty canvas and the dialog title read the constant', () => {
    const uses = (file: string, name: string) => expect(fs.readFileSync(path.join(ROOT, file), 'utf-8'), file).toContain(`{${name}}`);
    uses('webview/components/Toolbar/Toolbar.tsx', 'ADD_EXISTING_TABLES_LABEL');
    uses('webview/components/Toolbar/Toolbar.tsx', 'ADD_MENU_LABEL');
    uses('webview/components/EmptyCanvas/EmptyCanvas.tsx', 'ADD_EXISTING_TABLES_LABEL');
    uses('webview/components/AddExistingModelDialog/AddExistingModelDialog.tsx', 'ADD_EXISTING_TABLES_LABEL');
  });

  it('the way to it is built from the toolbar\'s labels', () => {
    expect(ADD_EXISTING_TABLES_PATH).toBe(`+ ${ADD_MENU_LABEL} → ${ADD_EXISTING_TABLES_LABEL}`);
  });
});
