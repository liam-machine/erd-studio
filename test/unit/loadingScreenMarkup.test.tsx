// @vitest-environment jsdom
/**
 * The canvas page's HTML carries the loading screen's first state as static
 * markup inside #root (`SemanticEditorProvider.getHtmlForWebview`), so the
 * editor shows the spinner while the script bundle loads and runs instead of
 * a blank page. React's first render must be the very same markup, or the
 * handover would flash or jump; and the page's security policy stays as it
 * was: scripts by nonce only, the markup needing no script and no inline style.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { cleanup, render } from '@testing-library/react';

import { SemanticEditorProvider } from '../../src/providers/SemanticEditorProvider';
import { LOADING_QUIET_MS, LoadingScreen } from '../../webview/components/LoadingScreen/LoadingScreen';

let extensionRoot: string;

beforeEach(() => {
  extensionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-loading-markup-'));
  fs.mkdirSync(path.join(extensionRoot, 'dist'));
  fs.writeFileSync(path.join(extensionRoot, 'dist', 'webview.js'), '');
});

afterEach(() => {
  cleanup();
  fs.rmSync(extensionRoot, { recursive: true, force: true });
});

function canvasHtml(): string {
  const context = { extensionUri: vscode.Uri.file(extensionRoot) } as unknown as import('vscode').ExtensionContext;
  const provider = new SemanticEditorProvider(context, ...(new Array(8).fill(undefined) as [never, never, never, never, never, never, never, never]));
  const webview = { cspSource: 'https://mock-csp-source', asWebviewUri: (uri: unknown) => uri };
  return (provider as unknown as { getHtmlForWebview(w: unknown): string }).getHtmlForWebview(webview);
}

describe('the canvas page\'s loading markup', () => {
  it('#root holds exactly what React draws first (the spinner alone, the lines held in place)', () => {
    const html = canvasHtml();
    const inRoot = /<div id="root">([\s\S]*?)<\/div>\s*<script/.exec(html)?.[1];
    const reactFirst = render(<LoadingScreen loading={null} startedAt={0} now={() => 0} />).container.innerHTML;
    expect(inRoot).toBe(reactFirst);
    expect(reactFirst).toContain('loading-screen--quiet');
    expect(reactFirst).toContain('editor-message__spinner');
  });

  it('the policy is unchanged: scripts by nonce only, the markup needs no script and no style attribute', () => {
    const html = canvasHtml();
    const csp = /content="(default-src[^"]*)"/.exec(html)?.[1].replace(/\s+/g, ' ') ?? '';
    expect(csp).toMatch(/script-src https:\/\/mock-csp-source 'nonce-[^']+';/);
    expect(csp).not.toMatch(/script-src[^;]*unsafe/);
    const body = /<body>([\s\S]*)<\/body>/.exec(html)?.[1] ?? '';
    // The layout worker's code, then the bundle that reads it; both files, nothing inline.
    const scripts = [...body.matchAll(/<script nonce="[^"]+" src="([^"]+)"><\/script>/g)].map((m) => path.basename(m[1]));
    expect(scripts).toEqual(['elkWorker.js', 'webview.js']);
    expect(body.match(/<script/g)).toHaveLength(2);
    expect(body).not.toMatch(/\sstyle=/);
    // Theme-coloured by the page's stylesheet, linked in the head as before.
    expect(html).toMatch(/<link rel="stylesheet" href="[^"]*webview\.css">/);
  });
});

describe('the page before its script runs (#442 follow-up)', () => {
  const css = fs.readFileSync(path.join(__dirname, '../../webview/components/LoadingScreen/LoadingScreen.css'), 'utf8');

  it('says "Still opening" after 10 s from the stylesheet alone, only while the screen is quiet', () => {
    // Shown by an animation that starts with the page (no script needed) and waits 10 s.
    expect(css).toMatch(/\.loading-screen--quiet \.loading-screen__more \{\s*animation: loading-screen-still-opening 0s linear 10s forwards;/);
    expect(css).toMatch(/@keyframes loading-screen-still-opening \{\s*to \{\s*opacity: 1;\s*visibility: visible;/);
    expect(css).toContain(".loading-screen--quiet .loading-screen__patience::before {\n  content: 'Still opening. VS Code may be busy starting up, which can take a minute.';");
    // The static markup carries the quiet state and the empty line the words go in.
    const html = canvasHtml();
    expect(html).toContain('loading-screen--quiet');
    expect(html).toContain('<p class="loading-screen__patience" aria-live="polite"></p>');
  });

  it('React leaves the quiet state long before 10 s, so a mounted page never shows it', () => {
    expect(LOADING_QUIET_MS).toBeLessThan(10_000);
    const later = render(<LoadingScreen loading={null} startedAt={0} now={() => LOADING_QUIET_MS} />).container.innerHTML;
    expect(later).not.toContain('loading-screen--quiet');
  });
});
