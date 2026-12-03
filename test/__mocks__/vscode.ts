// Manual mock of the vscode module for Vitest unit tests.
// Add stubs here as services are implemented and tests need them.

import * as fs from 'fs';
import * as path from 'path';

// ---------------------------------------------------------------------------
// Configuration (workspace.getConfiguration)
// ---------------------------------------------------------------------------

/** Per-scope values of one setting, mirroring `WorkspaceConfiguration.inspect()`. */
export interface MockConfigValues<T = unknown> {
  defaultValue?: T;
  globalValue?: T;
  workspaceValue?: T;
  workspaceFolderValue?: T;
}

/** Configured settings keyed by `<section>.<key>` (e.g. `erdStudio.semanticDir`). */
const _mockConfigValues = new Map<string, MockConfigValues>();

/** Configure the scoped values of one setting; scopes left out stay unset. */
export function _setMockConfiguration(section: string, key: string, values: MockConfigValues): void {
  _mockConfigValues.set(`${section}.${key}`, { ...values });
}

/** Forget every configured setting (call in beforeEach). */
export function _resetMockConfiguration(): void {
  _mockConfigValues.clear();
}

/** Effective value the way VS Code resolves it: folder > workspace > global > default. */
function effectiveConfigValue(values: MockConfigValues | undefined): unknown {
  return (
    values?.workspaceFolderValue ??
    values?.workspaceValue ??
    values?.globalValue ??
    values?.defaultValue
  );
}

/** `vscode.ConfigurationTarget`, which `update()` takes as its scope. */
export const ConfigurationTarget = {
  Global: 1,
  Workspace: 2,
  WorkspaceFolder: 3,
} as const;

/** Which `MockConfigValues` field a ConfigurationTarget writes. */
const CONFIG_TARGET_FIELD: Record<number, keyof MockConfigValues> = {
  [ConfigurationTarget.Global]: 'globalValue',
  [ConfigurationTarget.Workspace]: 'workspaceValue',
  [ConfigurationTarget.WorkspaceFolder]: 'workspaceFolderValue',
};

/** Listeners registered through workspace.onDidChangeTextDocument. */
const _textDocumentChangeListeners: Array<(e: unknown) => unknown> = [];

/**
 * Fire workspace.onDidChangeTextDocument as VS Code does after a change to
 * `document` — e.g. `reason: TextDocumentChangeReason.Undo` for the native
 * undo Cmd+Z runs. Resolves once every (async) listener has finished.
 */
export async function _fireDidChangeTextDocument(
  document: unknown,
  reason?: TextDocumentChangeReason,
  /** The changes; `[]` is a dirty-state event (a save), as VS Code fires it. Defaults to one text change. */
  contentChanges: unknown[] = [{ rangeOffset: 0, rangeLength: 0, text: '' }],
): Promise<void> {
  await Promise.all([..._textDocumentChangeListeners].map((listener) => listener({ document, contentChanges, reason })));
}

/** Listeners registered through workspace.onDidSaveTextDocument. */
const _saveListeners: Array<(document: unknown) => unknown> = [];

/**
 * Fire workspace.onDidSaveTextDocument for `document`, as VS Code does once a
 * save of an open document has written it (a mock document's save() calls
 * this too). Resolves once every (async) listener has finished.
 */
export async function _fireDidSaveTextDocument(document: unknown): Promise<void> {
  await Promise.all([..._saveListeners].map((listener) => listener(document)));
}

/** Listeners registered through workspace.onDidRenameFiles. */
const _renameFilesListeners: Array<(e: unknown) => unknown> = [];

/**
 * Fire workspace.onDidRenameFiles as VS Code does after the Explorer (a drag
 * and drop, F2) or a WorkspaceEdit moved files. Resolves once every (async)
 * listener has finished.
 */
export async function _fireDidRenameFiles(files: ReadonlyArray<{ oldUri: unknown; newUri: unknown }>): Promise<void> {
  await Promise.all([..._renameFilesListeners].map((listener) => listener({ files })));
}

/** Listeners registered through workspace.onDidDeleteFiles. */
const _deleteFilesListeners: Array<(e: unknown) => unknown> = [];

/**
 * Fire workspace.onDidDeleteFiles as VS Code does after files are deleted,
 * an undo of a WorkspaceEdit's createFile among them. Resolves once every
 * (async) listener has finished.
 */
export async function _fireDidDeleteFiles(files: ReadonlyArray<unknown>): Promise<void> {
  await Promise.all([..._deleteFilesListeners].map((listener) => listener({ files })));
}

export enum TextDocumentChangeReason {
  Undo = 1,
  Redo = 2,
}

/** Text document content providers registered through `workspace`, in order. */
export const _contentProviders: Array<{ scheme: string; provider: { provideTextDocumentContent: (...args: unknown[]) => unknown } }> = [];

/** Listeners registered through `window.tabGroups.onDidChangeTabs` / `onDidChangeTabGroups`. */
const _tabListeners: Array<(e: unknown) => unknown> = [];
const _tabGroupListeners: Array<(e: unknown) => unknown> = [];

/** Subscribe `listener` to `list`, VS Code style. */
function _listen(list: Array<(e: unknown) => unknown>, listener: (e: unknown) => unknown) {
  list.push(listener);
  return { dispose: () => { const i = list.indexOf(listener); if (i >= 0) list.splice(i, 1); } };
}

/** Fire `window.tabGroups.onDidChangeTabs` (set `tabGroups.all` first, as VS Code updates it before the event). */
export function _fireDidChangeTabs(e: { opened?: unknown[]; closed?: unknown[]; changed?: unknown[] } = {}): void {
  for (const listener of [..._tabListeners]) listener({ opened: [], closed: [], changed: [], ...e });
}

/** Fire `window.tabGroups.onDidChangeTabGroups`. */
export function _fireDidChangeTabGroups(e: { opened?: unknown[]; closed?: unknown[]; changed?: unknown[] } = {}): void {
  for (const listener of [..._tabGroupListeners]) listener({ opened: [], closed: [], changed: [], ...e });
}

export const workspace = {
  getConfiguration: (section?: string) => ({
    get: (key: string, defaultValue?: unknown) => {
      const values = _mockConfigValues.get(section ? `${section}.${key}` : key);
      return effectiveConfigValue(values) ?? defaultValue;
    },
    /** Scoped values as VS Code reports them; every scope is undefined when nothing is configured. */
    inspect: (key: string) => {
      const fullKey = section ? `${section}.${key}` : key;
      return { key: fullKey, ...(_mockConfigValues.get(fullKey) ?? {}) } as { key: string } & MockConfigValues;
    },
    /**
     * Write one scope of a setting, so a test can read back what production
     * code actually persisted. Defaults to Global, as VS Code does when no
     * target is given and the setting has no workspace value.
     */
    update: async (key: string, value: unknown, target: number = ConfigurationTarget.Global) => {
      const fullKey = section ? `${section}.${key}` : key;
      const field = CONFIG_TARGET_FIELD[target] ?? 'globalValue';
      const current = _mockConfigValues.get(fullKey) ?? {};
      if (value === undefined) {
        delete current[field];
      } else {
        current[field] = value;
      }
      _mockConfigValues.set(fullKey, current);
    },
  }),
  workspaceFolders: [] as Array<{ uri: { fsPath: string }; name?: string; index?: number }>,
  textDocuments: [] as unknown[],
  /**
   * The path relative to the first workspace folder that holds it, else the
   * path itself. As in VS Code, the folder's name is prepended when
   * `includeWorkspaceFolder` is true, which is the default only in a
   * multi-root workspace.
   */
  asRelativePath(pathOrUri: string | { fsPath: string }, includeWorkspaceFolder?: boolean): string {
    const p = typeof pathOrUri === 'string' ? pathOrUri : pathOrUri.fsPath;
    const withFolder = includeWorkspaceFolder ?? workspace.workspaceFolders.length > 1;
    for (const folder of workspace.workspaceFolders) {
      const root = folder.uri.fsPath.replace(/\/+$/, '');
      if (!p.startsWith(`${root}/`)) continue;
      const relative = p.slice(root.length + 1);
      return withFolder ? `${folder.name ?? root.slice(root.lastIndexOf('/') + 1)}/${relative}` : relative;
    }
    return p;
  },
  // Replaced below with implementations backed by the mock document registry.
  applyEdit: async (_edit: unknown): Promise<boolean> => true,
  openTextDocument: async (_uriOrPath: unknown): Promise<unknown> => { throw new Error('not initialised'); },
  createFileSystemWatcher: () => ({
    onDidCreate: () => ({ dispose: () => {} }),
    onDidChange: () => ({ dispose: () => {} }),
    onDidDelete: () => ({ dispose: () => {} }),
    dispose: () => {},
  }),
  /** Registers a listener; `_fireDidChangeTextDocument` calls it. */
  onDidChangeTextDocument: (listener: (e: unknown) => unknown) => {
    _textDocumentChangeListeners.push(listener);
    return {
      dispose: () => {
        const idx = _textDocumentChangeListeners.indexOf(listener);
        if (idx !== -1) _textDocumentChangeListeners.splice(idx, 1);
      },
    };
  },
  /** Accepted and never fired: the DBML language guard registers one (its own tests pass their own events). */
  onDidOpenTextDocument: () => ({ dispose: () => {} }),
  /** Registers a listener; a mock document's save() and `_fireDidSaveTextDocument` call it. */
  onDidSaveTextDocument: (listener: (document: unknown) => unknown) => _listen(_saveListeners, listener),
  /** Registers a listener; `_fireDidRenameFiles` (and a WorkspaceEdit's renameFile) calls it. */
  onDidRenameFiles: (listener: (e: unknown) => unknown) => {
    _renameFilesListeners.push(listener);
    return {
      dispose: () => {
        const idx = _renameFilesListeners.indexOf(listener);
        if (idx !== -1) _renameFilesListeners.splice(idx, 1);
      },
    };
  },
  /** Registers a listener; `_fireDidDeleteFiles` calls it. */
  onDidDeleteFiles: (listener: (e: unknown) => unknown) => {
    _deleteFilesListeners.push(listener);
    return {
      dispose: () => {
        const idx = _deleteFilesListeners.indexOf(listener);
        if (idx !== -1) _deleteFilesListeners.splice(idx, 1);
      },
    };
  },
  onDidChangeConfiguration: () => ({ dispose: () => {} }),
  onDidChangeWorkspaceFolders: () => ({ dispose: () => {} }),
  /** Records the provider in `_contentProviders` (tests ask it for a document's text). */
  registerTextDocumentContentProvider: (scheme: string, provider: { provideTextDocumentContent: (...args: unknown[]) => unknown }) => {
    const entry = { scheme, provider };
    _contentProviders.push(entry);
    return { dispose: () => { const i = _contentProviders.indexOf(entry); if (i >= 0) _contentProviders.splice(i, 1); } };
  },
  /** Mirrors VS Code: the folder whose path contains the uri, deepest first. */
  getWorkspaceFolder(uri: { fsPath: string }) {
    const inside = (root: string) => uri.fsPath === root || uri.fsPath.startsWith(root.endsWith('/') ? root : `${root}/`);
    return [...workspace.workspaceFolders]
      .filter(f => inside(f.uri.fsPath))
      .sort((x, y) => y.uri.fsPath.length - x.uri.fsPath.length)[0];
  },
  findFiles: async () => [] as unknown[],
  fs: {
    readFile: async () => Buffer.from('{}'),
    writeFile: async () => {},
    stat: async () => ({ type: 1, ctime: 0, mtime: 0, size: 0 }),
    readDirectory: async () => [],
    delete: async () => {},
    createDirectory: async () => {},
  },
};

/** Every output channel created, oldest first (tests read `_lines` and `_shown`). */
export const _outputChannels: Array<{ name?: string; _lines: string[]; _shown: number }> = [];

const _windowStateListeners: Array<(e: { focused: boolean }) => void> = [];
/** Fire `window.onDidChangeWindowState` (the window gained or lost the focus). */
export function _fireDidChangeWindowState(focused: boolean): void {
  for (const listener of [..._windowStateListeners]) listener({ focused });
}

export const window = {
  onDidChangeWindowState: (listener: (e: { focused: boolean }) => void) => {
    _windowStateListeners.push(listener);
    return { dispose: () => { const i = _windowStateListeners.indexOf(listener); if (i >= 0) _windowStateListeners.splice(i, 1); } };
  },
  showInformationMessage: async () => undefined,
  showWarningMessage: async () => undefined,
  showErrorMessage: async () => undefined,
  showInputBox: async () => undefined,
  showQuickPick: async () => undefined,
  showOpenDialog: async () => _mockOpenDialogResult,
  setStatusBarMessage: (_message: string, _hideAfterTimeout?: number) => ({ dispose: () => {} }),
  /** A plain channel, or with `{ log: true }` a LogOutputChannel whose lines are kept in `_lines` (`[level] message args`). */
  createOutputChannel: (name?: string, _options?: unknown) => {
    const lines: string[] = [];
    const at = (level: string) => (message: unknown, ...args: unknown[]) => {
      lines.push([`[${level}] ${message instanceof Error ? message.message : String(message)}`, ...args.map((a) => (a instanceof Error ? a.message : String(a)))].join(' '));
    };
    const channel = {
      name,
      _lines: lines,
      _shown: 0,
      appendLine: (line: string) => { lines.push(line); },
      append: (text: string) => { lines.push(text); },
      show: () => { channel._shown++; },
      hide: () => {},
      clear: () => { lines.length = 0; },
      dispose: () => {},
      logLevel: 2,
      trace: at('trace'),
      debug: at('debug'),
      info: at('info'),
      warn: at('warn'),
      error: at('error'),
    };
    _outputChannels.push(channel);
    return channel;
  },
  showTextDocument: async () => undefined,
  /** Runs the task immediately with a no-op progress reporter. */
  withProgress: async <R>(
    _options: unknown,
    task: (progress: { report: (value: unknown) => void }, token: unknown) => Thenable<R>,
  ): Promise<R> =>
    task({ report: () => {} }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) }),
  registerTreeDataProvider: () => ({ dispose: () => {} }),
  registerCustomEditorProvider: () => ({ dispose: () => {} }),
  registerFileDecorationProvider: () => ({ dispose: () => {} }),
  registerWebviewViewProvider: (_viewId?: string, _provider?: unknown, _options?: unknown) => ({ dispose: () => {} }),
  createTreeView: (_viewId?: string, _options?: unknown) => ({ dispose: () => {} }),
  createStatusBarItem: (_alignment?: unknown, _priority?: number): MockStatusBarItem => ({
    text: '',
    tooltip: undefined,
    command: undefined,
    backgroundColor: undefined,
    show: () => {},
    hide: () => {},
    dispose: () => {},
  }),
  tabGroups: {
    all: [] as Array<{ tabs: Array<{ input: unknown }> }>,
    /** Set `activeTab` to `{ input: new TabInputCustom(uri, viewType) }` to simulate a focused canvas. */
    activeTabGroup: { activeTab: undefined as { input: unknown } | undefined },
    /** `_fireDidChangeTabs` calls these. (`close` is not mocked: a test that needs it sets it.) */
    onDidChangeTabs: (listener: (e: unknown) => unknown) => _listen(_tabListeners, listener),
    /** `_fireDidChangeTabGroups` calls these. */
    onDidChangeTabGroups: (listener: (e: unknown) => unknown) => _listen(_tabGroupListeners, listener),
  },
  /** Open terminals — createTerminal adds to this list; tests may splice to simulate close. */
  terminals: [] as MockTerminal[],
  createTerminal: (options?: MockTerminalOptions): MockTerminal => {
    const terminal = createMockTerminal(options?.name ?? 'terminal');
    terminal._options = options;
    const pty = options?.pty;
    if (pty) {
      terminal._pty = pty;
      pty.onDidWrite((text: string) => { terminal._written.push(text); });
      // The pty asked to close: VS Code disposes the terminal (no pty.close()) and fires onDidCloseTerminal.
      pty.onDidClose?.((code?: number | void) => {
        terminal._closedWith.push(code);
        _removeTerminal(terminal, false);
      });
    }
    window.terminals.push(terminal);
    return terminal;
  },
  /** `_closeTerminal` (and a pty terminal's dispose / close) fire these. */
  onDidCloseTerminal: (listener: (t: unknown) => unknown) => _listen(_terminalCloseListeners, listener),
  /** Every panel createWebviewPanel returned, in order (reset with `_resetMockWebviewPanels`). */
  _webviewPanels: [] as MockWebviewPanel[],
  createWebviewPanel: (viewType: string, title: string, column?: unknown, options?: Record<string, unknown>): MockWebviewPanel => {
    const panel = createMockWebviewPanel();
    panel.viewType = viewType;
    panel.title = title;
    panel._column = column;
    panel.webview.options = options ?? {};
    window._webviewPanels.push(panel);
    return panel;
  },
};

/** Forget every panel createWebviewPanel returned. */
export function _resetMockWebviewPanels(): void {
  window._webviewPanels.length = 0;
}

/** Installed extensions, by id — `_setMockExtensions(['anthropic.claude-code'])` simulates an install. */
let _mockExtensionIds = new Set<string>();
export function _setMockExtensions(ids: string[]): void {
  _mockExtensionIds = new Set(ids);
}
export const extensions = {
  getExtension: (id: string) => (_mockExtensionIds.has(id) ? { id, isActive: false, packageJSON: {} } : undefined),
};

/** Minimal mock of vscode.StatusBarItem. */
export interface MockStatusBarItem {
  text: string;
  tooltip: string | undefined;
  command: string | undefined;
  backgroundColor: unknown;
  show: () => void;
  hide: () => void;
  dispose: () => void;
}

export enum LogLevel {
  Off = 0,
  Trace = 1,
  Debug = 2,
  Info = 3,
  Warning = 4,
  Error = 5,
}

export enum FileType {
  Unknown = 0,
  File = 1,
  Directory = 2,
  SymbolicLink = 64,
}

export enum QuickPickItemKind {
  Separator = -1,
  Default = 0,
}

export enum InputBoxValidationSeverity {
  Info = 1,
  Warning = 2,
  Error = 3,
}

export enum StatusBarAlignment {
  Left = 1,
  Right = 2,
}

export enum ProgressLocation {
  SourceControl = 1,
  Window = 10,
  Notification = 15,
}

/** Mirrors `vscode.version`. */
export const version = '1.85.0-mock';

export enum UIKind {
  Desktop = 1,
  Web = 2,
}

export enum ExtensionMode {
  Production = 1,
  Development = 2,
  Test = 3,
}

export const env = {
  appName: 'Visual Studio Code',
  /** `undefined` when the window is local. */
  remoteName: undefined as string | undefined,
  uiKind: UIKind.Desktop,
  /** Resolves true (browser opened); spy on it to assert the URL a bug report opens. */
  openExternal: async (_target: unknown): Promise<boolean> => true,
  clipboard: {
    writeText: async (_text: string): Promise<void> => {},
    readText: async (): Promise<string> => '',
  },
  /** Flip with `_setMockTelemetryEnabled`, which also fires the change event. */
  isTelemetryEnabled: true,
  onDidChangeTelemetryEnabled: (listener: (enabled: boolean) => void) =>
    telemetryEnabledEmitter.event(listener as (...args: unknown[]) => void),
  /**
   * Mirrors VS Code's logger closely enough for the telemetry service: usage
   * events reach the sender only while telemetry is enabled, with the event
   * name prefixed by the extension id and the data cloned. Errors are passed
   * to `sendErrorData` the same way.
   */
  createTelemetryLogger: (
    sender: {
      sendEventData: (eventName: string, data?: Record<string, unknown>) => void;
      sendErrorData: (error: Error, data?: Record<string, unknown>) => void;
    },
    _options?: { ignoreBuiltInCommonProperties?: boolean },
  ) => ({
    get isUsageEnabled() { return env.isTelemetryEnabled; },
    get isErrorsEnabled() { return env.isTelemetryEnabled; },
    onDidChangeEnableStates: () => ({ dispose: () => {} }),
    logUsage: (eventName: string, data?: Record<string, unknown>) => {
      if (env.isTelemetryEnabled) {
        sender.sendEventData(`liamwynne.erd-studio/${eventName}`, JSON.parse(JSON.stringify(data ?? {})));
      }
    },
    logError: (error: Error | string, data?: Record<string, unknown>) => {
      if (env.isTelemetryEnabled) {
        sender.sendErrorData(error instanceof Error ? error : new Error(error), data);
      }
    },
    dispose: () => {},
  }),
};

/** A pseudoterminal as `createTerminal({ pty })` receives it. */
export interface MockPty {
  onDidWrite: (listener: (text: string) => void) => unknown;
  onDidClose?: (listener: (code?: number | void) => void) => unknown;
  open: (dimensions: unknown) => void;
  close: () => void;
  handleInput?: (data: string) => void;
}

export interface MockTerminalOptions {
  name?: string; cwd?: string; env?: Record<string, string>;
  shellPath?: string; shellArgs?: string[]; pty?: MockPty; isTransient?: boolean;
}

const _terminalCloseListeners: Array<(t: unknown) => unknown> = [];

/** Remove `terminal` (once), optionally telling its pty, and fire onDidCloseTerminal. */
function _removeTerminal(terminal: MockTerminal, closePty: boolean): void {
  const idx = window.terminals.indexOf(terminal);
  if (idx === -1) return;
  window.terminals.splice(idx, 1);
  terminal.exitStatus = terminal.exitStatus ?? { code: undefined };
  if (closePty) terminal._pty?.close();
  for (const l of [..._terminalCloseListeners]) l(terminal);
}

/** Test helper: the user closed `terminal` (its pty's `close()` runs, onDidCloseTerminal fires). */
export function _closeTerminal(terminal: MockTerminal): void {
  _removeTerminal(terminal, true);
}

/** Test helper: VS Code opened a pty terminal (calls `pty.open`). */
export function _openPty(terminal: MockTerminal): void {
  terminal._pty?.open(undefined);
}

/** Test helper: the user typed `data` into a pty terminal. */
export function _input(terminal: MockTerminal, data: string): void {
  terminal._pty?.handleInput?.(data);
}

/** Minimal mock of vscode.Terminal for launch-in-terminal handlers. */
export interface MockTerminal {
  name: string;
  exitStatus: { code: number | undefined } | undefined;
  show: () => void;
  sendText: (text: string, addNewLine?: boolean) => void;
  dispose: () => void;
  /** Test helper: every string passed to sendText, in order. */
  _sentText: string[];
  /** Test helper: the options createTerminal received. */
  _options?: MockTerminalOptions;
  /** Test helper: the pseudoterminal, for `createTerminal({ pty })`. */
  _pty?: MockPty;
  /** Test helper: everything the pty wrote. */
  _written: string[];
  /** Test helper: each value the pty's onDidClose fired with. */
  _closedWith: Array<number | void | undefined>;
}

export function createMockTerminal(name: string): MockTerminal {
  const terminal: MockTerminal = {
    name,
    exitStatus: undefined,
    show: () => {},
    sendText: (text: string) => {
      if (terminal.exitStatus !== undefined || !window.terminals.includes(terminal)) {
        throw new Error('Terminal has already been disposed');
      }
      terminal._sentText.push(text);
    },
    dispose: () => {
      if (terminal._pty) { _removeTerminal(terminal, true); }
      terminal.exitStatus = { code: undefined };
      const idx = window.terminals.indexOf(terminal);
      if (idx !== -1) window.terminals.splice(idx, 1);
    },
    _sentText: [],
    _written: [],
    _closedWith: [],
  };
  return terminal;
}

/** Minimal mock of vscode.TabInputCustom for the recovery service. */
export class TabInputCustom {
  constructor(public readonly uri: unknown, public readonly viewType: string) {}
}

/** Minimal mock of vscode.TabInputText: a text editor's tab. */
export class TabInputText {
  constructor(public readonly uri: unknown) {}
}

/** Every command registered via commands.registerCommand, in registration order. */
export const _registeredCommands: Array<{ command: string; callback: (...args: any[]) => unknown }> = [];

/** Forget every registered command (call in beforeEach when a test runs activate()). */
export function _resetRegisteredCommands(): void {
  _registeredCommands.length = 0;
}

export const commands = {
  /** Records the registration; like VS Code, registering an id twice throws. */
  registerCommand: (command: string, callback: (...args: any[]) => unknown) => {
    if (_registeredCommands.some((entry) => entry.command === command)) {
      throw new Error(`command '${command}' already exists`);
    }
    const entry = { command, callback };
    _registeredCommands.push(entry);
    return {
      dispose: () => {
        const idx = _registeredCommands.indexOf(entry);
        if (idx !== -1) _registeredCommands.splice(idx, 1);
      },
    };
  },
  /** Ids of every registered command (the `filterInternal` flag is ignored). */
  getCommands: async (_filterInternal?: boolean): Promise<string[]> => _registeredCommands.map((e) => e.command),
  /** Runs the registered handler when one exists (mirrors VS Code); resolves undefined otherwise. */
  executeCommand: async (command: string, ...args: unknown[]): Promise<unknown> => {
    const entry = _registeredCommands.find((e) => e.command === command);
    return entry ? await entry.callback(...args) : undefined;
  },
};

/** Creates a mock URI that stringifies to its path (matching VS Code webview behaviour). */
function createUri(uriPath: string) {
  return {
    fsPath: uriPath,
    scheme: 'file',
    path: uriPath,
    toString: () => uriPath,
  };
}

export const Uri = {
  file: (path: string) => createUri(path),
  parse: (uri: string) => createUri(uri),
  joinPath: (base: { path: string }, ...segments: string[]) =>
    createUri([base.path, ...segments].join('/')),
};

export enum TreeItemCollapsibleState {
  None = 0,
  Collapsed = 1,
  Expanded = 2,
}

export class TreeItem {
  label: string;
  description?: string;
  tooltip?: string;
  collapsibleState?: TreeItemCollapsibleState;
  iconPath?: unknown;
  command?: unknown;
  contextValue?: string;
  constructor(label: string, collapsibleState?: TreeItemCollapsibleState) {
    this.label = label;
    this.collapsibleState = collapsibleState;
  }
}

export class MarkdownString {
  value: string;
  isTrusted?: boolean;
  constructor(value = '', supportThemeIcons?: boolean) {
    this.value = value;
  }
}

export class ThemeColor {
  id: string;
  constructor(id: string) {
    this.id = id;
  }
}

export class ThemeIcon {
  id: string;
  color?: ThemeColor;
  constructor(id: string, color?: ThemeColor) {
    this.id = id;
    this.color = color;
  }
}

export class FileDecoration {
  constructor(
    public badge?: string,
    public tooltip?: string,
    public color?: ThemeColor,
  ) {}
}

export class EventEmitter {
  private listeners: Array<(...args: unknown[]) => void> = [];
  event = (listener: (...args: unknown[]) => void) => {
    this.listeners.push(listener);
    return { dispose: () => {} };
  };
  fire(data?: unknown) {
    for (const listener of this.listeners) {
      listener(data);
    }
  }
  dispose() {
    this.listeners = [];
  }
}

const telemetryEnabledEmitter = new EventEmitter();

/** Set `env.isTelemetryEnabled` and fire `onDidChangeTelemetryEnabled` when it changes. */
export function _setMockTelemetryEnabled(enabled: boolean): void {
  if (env.isTelemetryEnabled === enabled) return;
  env.isTelemetryEnabled = enabled;
  telemetryEnabledEmitter.fire(enabled);
}

export class Disposable {
  static from(...disposables: { dispose: () => void }[]) {
    return {
      dispose: () => {
        for (const d of disposables) {
          d.dispose();
        }
      },
    };
  }
}

/**
 * Mock DataTransferItem for drag-and-drop testing.
 */
export class DataTransferItem {
  constructor(public readonly value: unknown) {}
  asString(): Thenable<string> {
    return Promise.resolve(String(this.value));
  }
  asFile(): undefined {
    return undefined;
  }
}

/**
 * Mock DataTransfer for drag-and-drop testing.
 */
export class DataTransfer {
  private items = new Map<string, DataTransferItem>();

  get(mimeType: string): DataTransferItem | undefined {
    return this.items.get(mimeType);
  }

  set(mimeType: string, value: DataTransferItem): void {
    this.items.set(mimeType, value);
  }

  forEach(
    callback: (value: DataTransferItem, mimeType: string) => void,
  ): void {
    this.items.forEach((value, key) => callback(value, key));
  }
}

export enum ViewColumn {
  Active = -1,
  Beside = -2,
  One = 1,
  Two = 2,
}

// ---------------------------------------------------------------------------
// Helpers for testing CustomTextEditorProvider
// ---------------------------------------------------------------------------

/**
 * Create a mock WebviewPanel for use in unit tests.
 * Message handlers are captured so tests can simulate postMessage from webview.
 */
export function createMockWebviewPanel() {
  const messageHandlers: Array<(message: unknown) => void | Promise<void>> = [];
  const viewStateHandlers: Array<(e: { webviewPanel: { visible: boolean } }) => void> = [];
  const disposeHandlers: Array<() => void> = [];
  const postedMessages: unknown[] = [];

  // Like VS Code's ExtHostWebviewPanel: once disposed, `webview`, `visible`,
  // `active` and `title` throw "Webview is disposed", and
  // onDidDispose fires only after the panel is marked disposed, so a dispose
  // handler that reads `panel.webview` throws there as it does in VS Code.
  const assertNotDisposed = (): void => {
    if (panel._disposed) throw new Error('Webview is disposed');
  };
  let visibleState = true;
  let activeState = true;
  let titleState = '';
  const webview = {
    html: '',
    options: {} as Record<string, unknown>,
    cspSource: 'https://mock-csp-source',
    asWebviewUri: (uri: any) => uri,
    postMessage: async (message: unknown) => {
      postedMessages.push(message);
      return true;
    },
    onDidReceiveMessage: (handler: (message: unknown) => void | Promise<void>) => {
      messageHandlers.push(handler);
      return { dispose: () => {} };
    },
  };

  const panel = {
    get webview() {
      assertNotDisposed();
      return webview;
    },
    onDidChangeViewState: (handler: (e: { webviewPanel: { visible: boolean } }) => void) => {
      viewStateHandlers.push(handler);
      return { dispose: () => {} };
    },
    onDidDispose: (handler: () => void) => {
      disposeHandlers.push(handler);
      return { dispose: () => {} };
    },
    get visible(): boolean {
      assertNotDisposed();
      return visibleState;
    },
    set visible(value: boolean) {
      visibleState = value;
    },
    get active(): boolean {
      assertNotDisposed();
      return activeState;
    },
    set active(value: boolean) {
      activeState = value;
    },
    viewType: '',
    get title(): string {
      assertNotDisposed();
      return titleState;
    },
    set title(value: string) {
      titleState = value;
    },
    iconPath: undefined as unknown,
    /** Records each reveal's column in `_reveals`. */
    reveal: (column?: unknown) => {
      panel._reveals.push(column);
    },
    /** Like VS Code: fires onDidDispose once. */
    dispose: () => {
      if (panel._disposed) return;
      panel._disposed = true;
      for (const handler of disposeHandlers) {
        handler();
      }
    },

    // Test helpers (not part of VS Code API)
    /** The webview and title, readable after dispose (the real getters throw then). */
    get _webview() {
      return webview;
    },
    get _title(): string {
      return titleState;
    },
    _reveals: [] as unknown[],
    _disposed: false,
    _column: undefined as unknown,
    /** Dispatch a message to every handler; resolves once async handlers finish. */
    _simulateMessage: (message: unknown): Promise<void> =>
      Promise.all(messageHandlers.map((handler) => handler(message))).then(() => undefined),
    _simulateViewStateChange: (visible: boolean) => {
      for (const handler of viewStateHandlers) {
        handler({ webviewPanel: { visible } });
      }
    },
    /** VS Code closed the panel: marked disposed first (its getters throw), then onDidDispose fires. */
    _simulateDispose: () => {
      panel._disposed = true;
      for (const handler of disposeHandlers) {
        handler();
      }
    },
    _postedMessages: postedMessages,
  };

  return panel;
}

export type MockWebviewPanel = ReturnType<typeof createMockWebviewPanel>;

// ---------------------------------------------------------------------------
// Text documents + WorkspaceEdit (for testing mutation handlers end-to-end)
// ---------------------------------------------------------------------------

export class Position {
  constructor(public readonly line: number, public readonly character: number) {}
}

export class Range {
  constructor(public readonly start: Position, public readonly end: Position) {}
}

/** A text edit, as a formatting provider returns them. */
export class TextEdit {
  constructor(public readonly range: Range, public readonly newText: string) {}
  static replace(range: Range, newText: string): TextEdit { return new TextEdit(range, newText); }
  static insert(position: Position, newText: string): TextEdit { return new TextEdit(new Range(position, position), newText); }
  static delete(range: Range): TextEdit { return new TextEdit(range, ''); }
}

/** Document formatting providers registered through `languages`, in order (tests read and clear it). */
export const _formattingProviders: Array<{ selector: unknown; provider: { provideDocumentFormattingEdits: (...args: unknown[]) => unknown } }> = [];

/** Document drop edit providers registered through `languages`, in order (tests read and clear it). */
export const _dropEditProviders: Array<{ selector: unknown; provider: { provideDocumentDropEdits: (...args: unknown[]) => unknown } }> = [];

/** A drop-into-editor edit, as a drop edit provider returns it. */
export class DocumentDropEdit {
  additionalEdit?: unknown;
  constructor(public insertText: string) {}
}

export const languages = {
  getLanguages: async (): Promise<string[]> => ['plaintext', 'json', 'yaml', 'dbml'],
  /** Sets the mock document's `languageId` (the DBML language guard's tests pass their own). */
  setTextDocumentLanguage: async (document: { languageId?: string }, languageId: string) => { document.languageId = languageId; return document; },
  registerDocumentDropEditProvider: (selector: unknown, provider: { provideDocumentDropEdits: (...args: unknown[]) => unknown }) => {
    const entry = { selector, provider };
    _dropEditProviders.push(entry);
    return { dispose: () => { const i = _dropEditProviders.indexOf(entry); if (i >= 0) _dropEditProviders.splice(i, 1); } };
  },
  registerDocumentFormattingEditProvider: (selector: unknown, provider: { provideDocumentFormattingEdits: (...args: unknown[]) => unknown }) => {
    const entry = { selector, provider };
    _formattingProviders.push(entry);
    return { dispose: () => { const i = _formattingProviders.indexOf(entry); if (i >= 0) _formattingProviders.splice(i, 1); } };
  },
};

export interface MockTextDocument {
  uri: ReturnType<typeof createUri>;
  fileName: string;
  isDirty: boolean;
  isUntitled: boolean;
  lineCount: number;
  getText: () => string;
  positionAt: (offset: number) => Position;
  offsetAt: (position: Position) => number;
  save: () => Promise<boolean>;
  /** Test helper: replace the whole in-memory text (marks dirty). */
  _setText: (text: string) => void;
  /** Whether save() writes the in-memory text to `uri.fsPath`. */
  _persist: boolean;
}

/** Documents "open" in the mock workspace, keyed by uri string. */
export const _mockDocuments = new Map<string, MockTextDocument>();

type MockUri = { toString(): string; fsPath: string };

export type MockEditOp =
  | { kind: 'replace'; uri: MockUri; range: Range; newText: string }
  | { kind: 'insert'; uri: MockUri; position: Position; newText: string }
  | { kind: 'createFile'; uri: MockUri; options?: { overwrite?: boolean; ignoreIfExists?: boolean; contents?: Uint8Array } }
  | { kind: 'deleteFile'; uri: MockUri; options?: { ignoreIfNotExists?: boolean } }
  | { kind: 'renameFile'; oldUri: MockUri; newUri: MockUri; options?: { overwrite?: boolean } };

/**
 * Mock WorkspaceEdit — records operations in order so tests can assert which
 * resources were touched by a single applyEdit call.
 */
export class WorkspaceEdit {
  readonly _ops: MockEditOp[] = [];
  replace(uri: MockUri, range: Range, newText: string) {
    this._ops.push({ kind: 'replace', uri, range, newText });
  }
  insert(uri: MockUri, position: Position, newText: string) {
    this._ops.push({ kind: 'insert', uri, position, newText });
  }
  createFile(uri: MockUri, options?: { overwrite?: boolean; ignoreIfExists?: boolean; contents?: Uint8Array }) {
    this._ops.push({ kind: 'createFile', uri, options });
  }
  deleteFile(uri: MockUri, options?: { ignoreIfNotExists?: boolean }) {
    this._ops.push({ kind: 'deleteFile', uri, options });
  }
  renameFile(oldUri: MockUri, newUri: MockUri, options?: { overwrite?: boolean }) {
    this._ops.push({ kind: 'renameFile', oldUri, newUri, options });
  }
  /** Convenience for assertions: the ops touching a given fsPath. */
  _opsFor(fsPath: string): MockEditOp[] {
    return this._ops.filter((op) =>
      op.kind === 'renameFile' ? op.oldUri.fsPath === fsPath || op.newUri.fsPath === fsPath : op.uri.fsPath === fsPath,
    );
  }
}

/** Every WorkspaceEdit passed to workspace.applyEdit, in order. */
export const _appliedEdits: WorkspaceEdit[] = [];

/**
 * Set `applyEditResult` to false to make workspace.applyEdit reject (nothing
 * is applied). `applyEditPrefixes` scripts the next calls, one entry each: a
 * number n applies the edit's first n operations and then returns false, as
 * VS Code does when a file operation fails part way (it keeps the steps that
 * ran); `'ok'` applies the call normally.
 */
export const _mockWorkspaceState: { applyEditResult: boolean; applyEditPrefixes: Array<number | 'ok'> } = { applyEditResult: true, applyEditPrefixes: [] };

/** fsPaths whose document save() resolves false (see `_failMockSave`). */
const _failingSaves = new Set<string>();

/**
 * Make every save() of the document at `fsPath` resolve `false` without
 * writing — VS Code's answer when its copy is older than the file on disk
 * ("File Modified Since"). The document stays dirty.
 */
export function _failMockSave(fsPath: string): void {
  _failingSaves.add(path.resolve(fsPath));
}

/** Let the document at `fsPath` save again after `_failMockSave`. */
export function _unfailMockSave(fsPath: string): void {
  _failingSaves.delete(path.resolve(fsPath));
}

/**
 * Dispose the open document at `fsPath`, as VS Code does with documents an
 * extension opened but nobody is showing: the old object's save() rejects
 * "Document has been closed", and the next openTextDocument (or an applyEdit
 * touching the uri) gets a fresh object read from disk.
 */
export function _closeMockDocument(fsPath: string): void {
  const key = Uri.file(fsPath).toString();
  const doc = _mockDocuments.get(key);
  if (!doc) return;
  _mockDocuments.delete(key);
  workspace.textDocuments = workspace.textDocuments.filter((d) => d !== doc);
  (doc as MockTextDocument & { isClosed?: boolean }).isClosed = true;
  doc.save = async () => { throw new Error('Document has been closed'); };
}

/**
 * `editor.formatOnSave` for `.dbml` documents. When on, every save() runs the
 * registered document formatting providers first and applies their edits, as
 * VS Code's format-on-save participant does for an extension's save() too.
 */
export const _mockFormatOnSave: { enabled: boolean } = { enabled: false };

/** Run the formatting providers over `doc` and return its text with their edits applied (format on save). */
function formatOnSaveText(doc: MockTextDocument, text: string): string {
  if (!_mockFormatOnSave.enabled || !doc.uri.fsPath.endsWith('.dbml')) return text;
  let current = text;
  for (const { provider } of _formattingProviders) {
    const edits = (provider.provideDocumentFormattingEdits(doc, { tabSize: 2, insertSpaces: true }) ?? []) as TextEdit[];
    const spans = edits
      .map((e) => ({ start: doc.offsetAt(e.range.start), end: doc.offsetAt(e.range.end), text: e.newText }))
      .sort((a, b) => b.start - a.start);
    for (const e of spans) current = current.slice(0, e.start) + e.text + current.slice(e.end);
  }
  return current;
}

/** Reset documents, applied edits and applyEdit behaviour (call in beforeEach). */
export function _resetMockWorkspace(): void {
  _mockFormatOnSave.enabled = false;
  _failingSaves.clear();
  _mockDocuments.clear();
  _appliedEdits.length = 0;
  _mockWorkspaceState.applyEditResult = true;
  _mockWorkspaceState.applyEditPrefixes.length = 0;
  workspace.textDocuments = [];
  _textDocumentChangeListeners.length = 0;
  _renameFilesListeners.length = 0;
  _deleteFilesListeners.length = 0;
  _saveListeners.length = 0;
  _tabListeners.length = 0;
  _tabGroupListeners.length = 0;
  _contentProviders.length = 0;
  _dropEditProviders.length = 0;
}

/**
 * Create a mock TextDocument for use in unit tests.
 * With `persist: true`, save() writes the in-memory text to `fsPath`, which
 * lets handler tests observe the on-disk result the way the extension does.
 * The document is registered so workspace.applyEdit / openTextDocument find it.
 */
export function createMockTextDocument(fsPath: string, text = '{}', options: { persist?: boolean } = {}) {
  let current = text;
  const uri = Uri.file(fsPath);
  const doc: MockTextDocument = {
    uri,
    fileName: fsPath,
    isDirty: false,
    isUntitled: false,
    lineCount: text.split('\n').length,
    getText: () => current,
    positionAt: (offset: number) => {
      const clamped = Math.max(0, Math.min(offset, current.length));
      const before = current.slice(0, clamped);
      const line = (before.match(/\n/g) ?? []).length;
      const character = clamped - (before.lastIndexOf('\n') + 1);
      return new Position(line, character);
    },
    offsetAt: (position: Position) => {
      const lines = current.split('\n');
      let offset = 0;
      for (let i = 0; i < position.line && i < lines.length; i++) {
        offset += lines[i].length + 1;
      }
      return Math.min(current.length, offset + position.character);
    },
    save: async () => {
      if (_failingSaves.has(path.resolve(fsPath))) return false;
      const formatted = formatOnSaveText(doc, current);
      if (formatted !== current) doc._setText(formatted);
      if (doc._persist) {
        fs.writeFileSync(fsPath, current, 'utf-8');
      }
      doc.isDirty = false;
      // VS Code fires onDidSaveTextDocument for every save of an open document, an extension's included.
      for (const listener of [..._saveListeners]) void listener(doc);
      return true;
    },
    _setText: (next: string) => {
      current = next;
      doc.lineCount = next.split('\n').length;
      doc.isDirty = true;
    },
    _persist: options.persist ?? false,
  };
  _mockDocuments.set(uri.toString(), doc);
  return doc;
}

/**
 * Apply a mock WorkspaceEdit: text edits update registered documents in memory
 * (dirty until save()), file edits hit the real filesystem — mirroring VS Code,
 * where file operations are performed immediately but text edits need a save.
 */
async function applyMockEdit(edit: WorkspaceEdit): Promise<boolean> {
  _appliedEdits.push(edit);
  const scripted = _mockWorkspaceState.applyEditPrefixes.shift();
  if (scripted === undefined && !_mockWorkspaceState.applyEditResult) {
    return false;
  }
  const prefix = typeof scripted === 'number' ? scripted : edit._ops.length;
  // The files the edit moved: VS Code fires onDidRenameFiles for them, as for the Explorer's moves.
  const renamed: Array<{ oldUri: MockUri; newUri: MockUri }> = [];
  for (const op of edit._ops.slice(0, prefix)) {
    switch (op.kind) {
      case 'replace':
      case 'insert': {
        const doc = _mockDocuments.get(op.uri.toString()) ?? (await openMockDocument(op.uri.fsPath));
        const text = doc.getText();
        const start = op.kind === 'replace' ? doc.offsetAt(op.range.start) : doc.offsetAt(op.position);
        const end = op.kind === 'replace' ? doc.offsetAt(op.range.end) : start;
        doc._setText(text.slice(0, start) + op.newText + text.slice(end));
        break;
      }
      case 'createFile': {
        const exists = fs.existsSync(op.uri.fsPath);
        if (exists && !op.options?.overwrite) {
          if (op.options?.ignoreIfExists) break;
          return false;
        }
        fs.mkdirSync(path.dirname(op.uri.fsPath), { recursive: true });
        fs.writeFileSync(op.uri.fsPath, op.options?.contents ? Buffer.from(op.options.contents) : '');
        break;
      }
      case 'deleteFile': {
        if (!fs.existsSync(op.uri.fsPath)) {
          if (op.options?.ignoreIfNotExists) break;
          return false;
        }
        fs.rmSync(op.uri.fsPath, { recursive: true, force: true });
        _mockDocuments.delete(op.uri.toString());
        break;
      }
      case 'renameFile': {
        fs.mkdirSync(path.dirname(op.newUri.fsPath), { recursive: true });
        fs.renameSync(op.oldUri.fsPath, op.newUri.fsPath);
        renamed.push({ oldUri: op.oldUri, newUri: op.newUri });
        break;
      }
    }
  }
  if (renamed.length > 0) void _fireDidRenameFiles(renamed);
  return prefix >= edit._ops.length;
}

/** Open (or return the already-open) persisted document backed by a real file. */
async function openMockDocument(fsPath: string): Promise<MockTextDocument> {
  const key = Uri.file(fsPath).toString();
  const existing = _mockDocuments.get(key);
  if (existing) return existing;
  if (!fs.existsSync(fsPath)) {
    throw new Error(`cannot open ${fsPath}: file not found`);
  }
  const doc = createMockTextDocument(fsPath, fs.readFileSync(fsPath, 'utf-8'), { persist: true });
  workspace.textDocuments.push(doc);
  return doc;
}

workspace.applyEdit = applyMockEdit as unknown as typeof workspace.applyEdit;
workspace.openTextDocument = ((uriOrPath: string | { fsPath: string }) =>
  openMockDocument(typeof uriOrPath === 'string' ? uriOrPath : uriOrPath.fsPath)) as unknown as typeof workspace.openTextDocument;

export class CancellationTokenSource {
  token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) };
  cancel() { this.token.isCancellationRequested = true; }
  dispose() {}
}

// ---------------------------------------------------------------------------
// Helpers for testing FileSystemWatcher
// ---------------------------------------------------------------------------

export interface MockFileSystemWatcher {
  /** The glob pattern (RelativePattern) this watcher was created with. */
  _pattern?: unknown;
  onDidCreate: (handler: (uri: unknown) => void) => { dispose: () => void };
  onDidChange: (handler: (uri: unknown) => void) => { dispose: () => void };
  onDidDelete: (handler: (uri: unknown) => void) => { dispose: () => void };
  dispose: () => void;
  // Test helpers
  _simulateCreate: (uri: unknown) => void;
  _simulateChange: (uri: unknown) => void;
  _simulateDelete: (uri: unknown) => void;
}

/** Storage for all created file watchers (for test inspection) */
export const _mockFileWatchers: MockFileSystemWatcher[] = [];

/** Clear all mock file watchers (call in beforeEach) */
export function _clearMockFileWatchers(): void {
  _mockFileWatchers.length = 0;
}

/**
 * Create a mock FileSystemWatcher that captures event handlers.
 * The watcher is automatically added to _mockFileWatchers for test inspection.
 */
export function createMockFileSystemWatcher(): MockFileSystemWatcher {
  const handlers = {
    create: [] as Array<(uri: unknown) => void>,
    change: [] as Array<(uri: unknown) => void>,
    delete: [] as Array<(uri: unknown) => void>,
  };

  const watcher: MockFileSystemWatcher = {
    onDidCreate: (handler) => {
      handlers.create.push(handler);
      return { dispose: () => {} };
    },
    onDidChange: (handler) => {
      handlers.change.push(handler);
      return { dispose: () => {} };
    },
    onDidDelete: (handler) => {
      handlers.delete.push(handler);
      return { dispose: () => {} };
    },
    dispose: () => {},
    _simulateCreate: (uri) => handlers.create.forEach(h => h(uri)),
    _simulateChange: (uri) => handlers.change.forEach(h => h(uri)),
    _simulateDelete: (uri) => handlers.delete.forEach(h => h(uri)),
  };

  _mockFileWatchers.push(watcher);
  return watcher;
}

// Override workspace.createFileSystemWatcher to use the mock factory
workspace.createFileSystemWatcher = ((pattern?: unknown) => {
  const watcher = createMockFileSystemWatcher();
  watcher._pattern = pattern;
  return watcher;
}) as unknown as typeof workspace.createFileSystemWatcher;

/**
 * RelativePattern mock for file watchers
 */
export class RelativePattern {
  base: string;
  pattern: string;
  constructor(base: string | { uri: { fsPath: string } } | { fsPath: string }, pattern: string) {
    // A folder path, a WorkspaceFolder or a Uri, as VS Code takes them.
    this.base = typeof base === 'string' ? base : 'uri' in base ? base.uri.fsPath : base.fsPath;
    this.pattern = pattern;
  }
}

// ---------------------------------------------------------------------------
// Open dialog (unused by the current design; present so a host-side picker
// does not require another mock change)
// ---------------------------------------------------------------------------

let _mockOpenDialogResult: Array<{ fsPath: string }> | undefined;

/** Set what `window.showOpenDialog` resolves to; `undefined` means "cancelled". */
export function _setMockOpenDialogResult(result: Array<{ fsPath: string }> | undefined): void {
  _mockOpenDialogResult = result;
}

export function _resetMockOpenDialogResult(): void {
  _mockOpenDialogResult = undefined;
}

// ---------------------------------------------------------------------------
// Language Model API (feature-detected in production — absent by default here)
// ---------------------------------------------------------------------------

export interface MockLanguageModel {
  id: string;
  name: string;
  /** Text the model returns for any request. */
  reply: string;
  /**
   * When set, `sendRequest` rejects with this instead of replying — what VS
   * Code does when the user dismisses its language model access dialog.
   */
  error?: unknown;
}

/** The subset of `vscode.lm` the feature-detection shim reaches for. */
export interface MockLanguageModelNamespace {
  selectChatModels(selector?: { vendor?: string; family?: string }): Promise<
    Array<{
      id: string;
      name: string;
      sendRequest(
        messages: unknown[],
        options?: unknown,
        token?: unknown,
      ): Promise<{ text: AsyncIterable<string> }>;
    }>
  >;
}

/**
 * `vscode.lm` — undefined unless a test installs one, so the production
 * feature-detection path (`typeof api.lm?.selectChatModels === 'function'`)
 * behaves exactly as it does on a VS Code 1.85 host, where the namespace does
 * not exist at all.
 *
 * These are `let` exports rather than properties on a frozen namespace object
 * because a module namespace cannot gain new keys at runtime; the ESM live
 * binding gives production code the current value on every read.
 */
export let lm: MockLanguageModelNamespace | undefined;

export let LanguageModelChatMessage: { User(content: string): unknown } | undefined;

let _mockLanguageModels: MockLanguageModel[] | null = null;

/**
 * Install a fake `vscode.lm`. Pass `null`/`undefined` (the default) to remove
 * the namespace, which is what a VS Code 1.85 host looks like.
 */
export function _setMockLanguageModels(models: MockLanguageModel[] | null | undefined): void {
  _mockLanguageModels = models ?? null;
  if (_mockLanguageModels === null) {
    lm = undefined;
    LanguageModelChatMessage = undefined;
    return;
  }
  lm = {
    selectChatModels: async (_selector?: { vendor?: string; family?: string }) =>
      (_mockLanguageModels ?? []).map((model) => ({
        id: model.id,
        name: model.name,
        sendRequest: async () => {
          if (model.error !== undefined) throw model.error;
          return {
            text: (async function* () {
              yield model.reply;
            })(),
          };
        },
      })),
  };
  LanguageModelChatMessage = {
    User: (content: string) => ({ role: 'user', content }),
  };
}

/** Remove the fake `vscode.lm` (call in beforeEach). */
export function _resetMockLanguageModels(): void {
  _setMockLanguageModels(null);
}

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

export interface MockAuthSession {
  id: string;
  accessToken: string;
  account: { id: string; label: string };
  scopes: string[];
}

let _mockGithubSession: MockAuthSession | null = null;
let _mockAuthError: unknown = null;

/** Install (or clear) the session returned by `authentication.getSession`. */
export function _setMockGithubSession(session: MockAuthSession | null): void {
  _mockGithubSession = session;
}

/**
 * Make `authentication.getSession` reject, as it does on a host with no GitHub
 * authentication provider registered (the built-in extension disabled, some
 * remote hosts). Pass `null` to go back to resolving normally.
 */
export function _setMockAuthError(error: unknown): void {
  _mockAuthError = error;
}

export function _resetMockGithubSession(): void {
  _mockGithubSession = null;
  _mockAuthError = null;
}

export const authentication = {
  /**
   * Resolves `undefined` by default, so the silent "no session" path is what a
   * test gets unless it opts in. `createIfNone` mints one, mirroring the
   * interactive sign-in.
   */
  getSession: async (
    _providerId: string,
    _scopes: readonly string[],
    options?: { silent?: boolean; createIfNone?: boolean },
  ): Promise<MockAuthSession | undefined> => {
    if (_mockAuthError) throw _mockAuthError;
    if (_mockGithubSession) return _mockGithubSession;
    if (options?.createIfNone) {
      _mockGithubSession = {
        id: 'mock-session',
        accessToken: 'mock-token',
        account: { id: '1', label: 'mockuser' },
        scopes: ['read:user'],
      };
      return _mockGithubSession;
    }
    return undefined;
  },
  onDidChangeSessions: (_listener: (e: unknown) => void) => ({ dispose: () => {} }),
};

// ---------------------------------------------------------------------------
// ExtensionContext building blocks (SecretStorage / Memento)
// ---------------------------------------------------------------------------

/** Minimal mock of vscode.SecretStorage. */
export interface MockSecretStorage {
  get(key: string): Promise<string | undefined>;
  store(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  onDidChange: (listener: (e: { key: string }) => void) => { dispose: () => void };
  /** Test helper: seed a value without going through store(). */
  _seed(key: string, value: string): void;
}

/** Build a Map-backed SecretStorage for an ExtensionContext fake. */
export function createMockSecretStorage(): MockSecretStorage {
  const store = new Map<string, string>();
  return {
    get: async (key) => store.get(key),
    store: async (key, value) => {
      store.set(key, value);
    },
    delete: async (key) => {
      store.delete(key);
    },
    onDidChange: () => ({ dispose: () => {} }),
    _seed: (key, value) => {
      store.set(key, value);
    },
  };
}

/** Minimal mock of vscode.Memento — `get` / `update` / `keys`, as production uses. */
export interface MockMemento {
  get<T>(key: string, defaultValue?: T): T | undefined;
  update(key: string, value: unknown): Promise<void>;
  /** Every key stored (#332 reads it once at activation). */
  keys(): readonly string[];
  /** Test helper: seed a value without going through update(). */
  _seed(key: string, value: unknown): void;
}

/** Build a Map-backed Memento for an ExtensionContext fake. */
export function createMockMemento(seed?: Iterable<readonly [string, unknown]>): MockMemento {
  const store = new Map<string, unknown>(seed ?? []);
  return {
    get: <T>(key: string, defaultValue?: T) =>
      (store.has(key) ? (store.get(key) as T) : defaultValue),
    update: async (key: string, value: unknown) => {
      store.set(key, value);
    },
    keys: () => [...store.keys()],
    _seed: (key: string, value: unknown) => {
      store.set(key, value);
    },
  };
}

/** The pieces of an ExtensionContext fake every suite needs. */
export interface MockExtensionContextOptions {
  /** Root the globalStorageUri is placed under. */
  storageRoot: string;
  extensionRoot: string;
  packageJSON?: unknown;
  globalStateSeed?: Iterable<readonly [string, unknown]>;
  workspaceStateSeed?: Iterable<readonly [string, unknown]>;
  extensionMode?: ExtensionMode;
}

/**
 * Shared ExtensionContext factory. Every fake needs `secrets` and a real
 * `globalState` now that the feedback services read both, so build them here
 * rather than repeating an object literal in each suite.
 */
export function createMockExtensionContext(options: MockExtensionContextOptions) {
  return {
    subscriptions: [] as Array<{ dispose: () => void }>,
    extension: { packageJSON: options.packageJSON ?? { version: '0.0.0-test' } },
    extensionMode: options.extensionMode ?? ExtensionMode.Production,
    extensionUri: Uri.file(options.extensionRoot),
    globalStorageUri: Uri.file(`${options.storageRoot}/.global-storage`),
    globalState: createMockMemento(options.globalStateSeed),
    workspaceState: createMockMemento(options.workspaceStateSeed),
    secrets: createMockSecretStorage(),
  };
}
