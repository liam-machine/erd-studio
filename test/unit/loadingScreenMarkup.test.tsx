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
import { LoadingScreen } from '../../webview/components/LoadingScreen/LoadingScreen';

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
    expect(body.match(/<script/g)).toHaveLength(1);
    expect(body).not.toMatch(/\sstyle=/);
    // Theme-coloured by the page's stylesheet, linked in the head as before.
    expect(html).toMatch(/<link rel="stylesheet" href="[^"]*webview\.css">/);
  });
});
