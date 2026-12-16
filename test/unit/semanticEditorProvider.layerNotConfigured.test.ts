/**
 * #439: a diagram whose folder is not one of the project's layers. The file is
 * fine, so the canvas says the folder is at fault (the words doctor shares),
 * offers New Layer… named for the folder and Open layers.json, counts which
 * refusal it was, and opens by itself once the layer is added.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { SemanticEditorProvider } from '../../src/providers/SemanticEditorProvider';
import { SubjectAreaService } from '../../src/services/domainService';
import { telemetry } from '../../src/services/telemetryService';
import { LayerService } from '../../src/services/layerService';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { ManifestService } from '../../src/services/manifestService';
import { YmlParserService } from '../../src/services/ymlParserService';
import { TemplateService } from '../../src/services/templateService';
import { SelectorsService } from '../../src/services/selectorsService';

const REPO_ROOT = path.resolve(__dirname, '../..');
const FIXTURE = path.join(REPO_ROOT, 'test', 'fixtures', 'dbml-native');
type Posted = { type: string; payload?: any };
const errors = (p: any) => (p._postedMessages as Posted[]).filter((m) => m.type === 'error');
const loaded = (p: any) => (p._postedMessages as Posted[]).filter((m) => m.type === 'domainLoaded');

function makeDoc(fsPath: string) {
  const text = fs.readFileSync(fsPath, 'utf-8');
  return { uri: vscode.Uri.file(fsPath), isDirty: false, isClosed: false, getText: () => text,
    get lineCount() { return text.split('\n').length; }, positionAt: (o: number) => ({ offset: o }), save: vi.fn(async () => true) };
}
function build(rootDir: string) {
  const layerService = new LayerService(rootDir, '.erd-studio');
  const sas = new SubjectAreaService(layerService);
  const tls = new TableLibraryService(rootDir, '.erd-studio');
  sas.setTableLibraryService(tls);
  const context = { extensionUri: vscode.Uri.file(REPO_ROOT), globalStorageUri: vscode.Uri.file(path.join(rootDir, '.gs')),
    extension: { packageJSON: { version: '0.0.0-test' } }, globalState: { get: () => true, update: async () => {} },
    secrets: vscode.createMockSecretStorage(), subscriptions: [] } as any;
  const provider = new SemanticEditorProvider(context, sas, new ManifestService(), new YmlParserService(), new TemplateService(),
    layerService, rootDir, new SelectorsService(sas, rootDir, '.erd-studio'), tls);
  return { provider, layerService, sas };
}
async function open(rootDir: string, file: string) {
  const b = build(rootDir);
  const panel = vscode.createMockWebviewPanel();
  await b.provider.resolveCustomTextEditor(makeDoc(file) as any, panel as any, {} as any);
  panel._simulateMessage({ type: 'ready' });
  return { ...b, panel };
}

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-439-'));
  fs.cpSync(FIXTURE, root, { recursive: true });
  // The reported scene: the gold layer folder renamed to sales/ in the Explorer.
  fs.renameSync(path.join(root, '.erd-studio', 'gold'), path.join(root, '.erd-studio', 'sales'));
  vscode._resetMockWorkspace();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

describe('#439 a DBML diagram in a folder that is not a layer', () => {
  const diagram = () => path.join(root, '.erd-studio', 'sales', 'diagrams', 'sales.dbml');

  it('says the folder is at fault, not the file, and counts which refusal it was', async () => {
    const error = vi.spyOn(telemetry, 'error');
    const { panel } = await open(root, diagram());
    await vi.waitFor(() => expect(errors(panel)).toHaveLength(1), { timeout: 4000, interval: 10 });
    expect(errors(panel)[0].payload).toEqual({
      message: "This diagram is in .erd-studio/sales/, and sales/ is not in layers.json (its layers are silver, gold). "
        + "Add the layer, or move the diagram into one of those layers' diagrams/ folders. The diagram's file itself is fine.",
      kind: 'invalid',
      layerProblem: { addable: true, layersFile: '.erd-studio/layers.json' },
    });
    expect(error.mock.calls.map((c) => c[0])).toEqual(['domainLoad', 'domainLoadInvalid', 'domainLoadInvalidLayer']);
  });

  it('with no layers.json, says only the default layers open and offers no layers file', async () => {
    fs.rmSync(path.join(root, '.erd-studio', 'layers.json'));
    const { panel } = await open(root, diagram());
    await vi.waitFor(() => expect(errors(panel)).toHaveLength(1), { timeout: 4000, interval: 10 });
    expect(errors(panel)[0].payload).toEqual({
      message: "This diagram is in .erd-studio/sales/, and sales/ is not a layer: with no layers.json only the default layers (silver, gold) open. "
        + "Add the layer, or move the diagram into one of those layers' diagrams/ folders. The diagram's file itself is fine.",
      kind: 'invalid',
      layerProblem: { addable: true },
    });
  });

  it('with a layers.json that does not read, says to fix it, not to add a layer', async () => {
    fs.writeFileSync(path.join(root, '.erd-studio', 'layers.json'), '{ "layers": [ ');
    const { panel } = await open(root, diagram());
    await vi.waitFor(() => expect(errors(panel)).toHaveLength(1), { timeout: 4000, interval: 10 });
    const payload = errors(panel)[0].payload;
    expect(payload.message).toContain('.erd-studio/layers.json has a mistake');
    expect(payload.layerProblem).toEqual({ addable: false, layersFile: '.erd-studio/layers.json', layersBroken: true });
  });

  it('New Layer… runs the command named for the folder, and the canvas opens once the layer is added', async () => {
    const execute = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined as never);
    const { panel, provider, layerService } = await open(root, diagram());
    await vi.waitFor(() => expect(errors(panel)).toHaveLength(1), { timeout: 4000, interval: 10 });

    panel._simulateMessage({ type: 'addDiagramLayer' });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledWith('erdStudio.addLayer', { name: 'sales' }), { timeout: 4000, interval: 10 });

    // What erdStudio.addLayer does on a yes: write the layer, then redraw every open canvas (no Retry).
    await layerService.addLayer({ id: 'sales', label: 'Sales', abbreviation: 'SAL', color: '#123456', creatable: true });
    await provider.refreshAllOpenSubjectAreas();
    await vi.waitFor(() => expect(loaded(panel).length).toBeGreaterThan(0), { timeout: 4000, interval: 10 });
    expect(loaded(panel)[0].payload.models).toHaveLength(6);
  });

  it('refuses a payload on addDiagramLayer', async () => {
    const execute = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined as never);
    const { panel } = await open(root, diagram());
    await vi.waitFor(() => expect(errors(panel)).toHaveLength(1), { timeout: 4000, interval: 10 });
    panel._simulateMessage({ type: 'addDiagramLayer', payload: { name: '../elsewhere' } });
    await vi.waitFor(() => expect(errors(panel)).toHaveLength(2), { timeout: 4000, interval: 10 });
    expect(execute).not.toHaveBeenCalledWith('erdStudio.addLayer', expect.anything());
  });

  it('a JSON diagram whose own "layer" is not a layer either says which of the two to change', async () => {
    const dbt = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-439j-'));
    try {
      fs.cpSync(path.join(REPO_ROOT, 'test/fixtures/dbt-project'), dbt, { recursive: true });
      fs.renameSync(path.join(dbt, '.erd-studio', 'silver'), path.join(dbt, '.erd-studio', 'sales'));
      const jf = path.join(dbt, '.erd-studio', 'sales', 'showcase.json');
      fs.writeFileSync(jf, fs.readFileSync(jf, 'utf-8').replace('"layer": "silver"', '"layer": "marts"'));
      const error = vi.spyOn(telemetry, 'error');
      const { panel } = await open(dbt, jf);
      await vi.waitFor(() => expect(errors(panel)).toHaveLength(1), { timeout: 4000, interval: 10 });
      expect(errors(panel)[0].payload.message).toBe(
        "This diagram's \"layer\" is \"marts\", and neither it nor the diagram's folder .erd-studio/sales/ is one of the project's layers (silver, gold). "
        + "Change \"layer\" to one of them, add the layer, or move the diagram into one of those layers' folders.",
      );
      expect(error.mock.calls.map((c) => c[0])).toContain('domainLoadInvalidLayer');
    } finally {
      fs.rmSync(dbt, { recursive: true, force: true });
    }
  });
});
