/**
 * Writing a NEW subject area and the table files it needs, all or nothing —
 * the one write path **Import from dbt…** (`src/commands/drawFromDbt.ts`) and
 * **Import DBML…** (`src/commands/importDbml.ts`) share.
 *
 * In order: the default `layers.json` when the project has no ERD folder yet
 * (as Set Up Semantic Domains Directory writes it), the layer folder, each new
 * table file (`saveTable`, in the folder the caller chose), the subject area
 * file (created with the `wx` flag, so a name taken since it was checked is
 * never overwritten), and last the existing library tables that gained a
 * relationship. Every write is recorded as an own write after its bytes land.
 * Any failure puts everything back: new table files deleted, the subject area
 * file removed, changed library files restored to the text they held, and a
 * folder the write created removed again.
 *
 * In a project that writes DBML (§3.2) the subject area is a `.dbml` diagram
 * (`<layer>/diagrams/<name>.dbml`): its table files, relationships files,
 * diagram (positions in its `erd_layout`), the settle re-render of other DBML
 * diagrams and a new project's `README.md` are one library batch
 * (`applyDbmlBatch`), written by `writeFilesWithRollback`, which restores a
 * snapshot of every file it wrote on failure — never a `deleteTable`, which
 * for DBML is the D16 cascade and would edit other owners' files.
 *
 * Neither a direct `fs` write in a provider handler nor a canvas edit: these
 * are new files a command creates, which is why they are not an
 * `applySubjectAreaEdit` (the same as `createDomain`). What a failure means to
 * the user — and its message — stays with each command; this returns what
 * happened. No `vscode` import.
 */

import * as fs from 'fs';
import * as path from 'path';

import { assignTableRefs, dbmlTreePathOf, diagramPathOf, rekeySubjectArea, subjectAreaStorageOf, tableIdOfPath } from '@erd-studio/core';
import type { Annotation, NodePosition, SampleData, TableId } from '@erd-studio/core';
import { DBML_CONVERT_FIRST_MESSAGE, DbmlEditRefused } from '@erd-studio/core/dbml';
import { renderNewSubjectAreaDbml } from './dbmlWriters';

import { ownWrites } from './ownWriteTracker';
import { classifyWriteFailure, failedPath, projectRelative } from './commandErrors';
import {
  DuplicateKeyWriteRefused,
  RelationshipsRewriteRefused,
  TableNamingWriteRefused,
  type TableLibraryService,
} from './logicalModelService';
import type { LayerService } from './layerService';
import type { FileWrite } from './fileWrites';
import { FileWriteExists, FileWriteRollbackFailed, type FileWriteIo } from './fsFileWrites';
import { UnsavedFilesRefused } from './fileWrites';
import type { DbmlLibraryWritePlan } from './dbmlLibraryWrites';
import { semanticReadmeCreate } from './semanticReadme';
import type { SemanticTable } from '../types/semantic';

/** A new table's save: created, with its sample rows when the write gives it some. */
function newTableSave(model: SemanticTable, sampleData: ReadonlyMap<SemanticTable, SampleData> | undefined): { model: SemanticTable; create: true; sampleData?: SampleData } {
  const rows = sampleData?.get(model);
  return rows ? { model, create: true, sampleData: rows } : { model, create: true };
}

export interface NewSubjectAreaWrite {
  workspaceRoot: string;
  semanticDir: string;
  /** The new subject area file: `<semanticDir>/<layer>/<name>.json`, or `<semanticDir>/<layer>/diagrams/<name>.dbml`. */
  domainPath: string;
  /** Table files to create, each with `saveTable(table, folder)`. */
  newTables: readonly SemanticTable[];
  /**
   * Sample rows (D37) for some of {@link newTables}, by the table: written
   * as each new DBML table file's `records` block (a YAML table has no place
   * for them; Import reports that instead).
   */
  sampleData?: ReadonlyMap<SemanticTable, SampleData>;
  /** The library folder new tables go in (a layer folder), or undefined for the top level. */
  folder?: string;
  /**
   * New DBML tables keep the schema they bring as their schema folder
   * (Import: the source's qualifier), instead of the diagram layer's (§2.4).
   */
  schemaFromSource?: boolean;
  /**
   * Existing library tables that gained relationships, saved after the
   * subject area file is on disk. One that is also in `newTables` is skipped
   * (it was saved with them).
   */
  changedTables: readonly SemanticTable[];
  /**
   * The table each of {@link changedTables} is, where its name alone cannot
   * say (another schema folder has a table of its name): saved as that table.
   */
  changedTableIds?: ReadonlyMap<SemanticTable, TableId>;
  /**
   * The subject area: a JSON file's text, or (for a `.dbml` `domainPath`)
   * the v5 object a DBML diagram is rendered from (`domain`, `description`,
   * `modelFolder`, `logical.models`, `viewConfig.positions` and
   * `.annotations`; its relationships must already be routed to the
   * library, D5). `tableNaming` is whether the project writes the v6 naming
   * (#182), asked before the first table file lands. Called inside the
   * write, so a throw is rolled back like any failure.
   */
  documentText(tableNaming: boolean): string;
  /** The DBML diagram's v5 object (`domainPath` ends in `.dbml`). */
  document?(): Record<string, unknown>;
}

export interface NewSubjectAreaWriteServices {
  layerService: Pick<LayerService, 'getAllLayers' | 'saveConfig'>;
  tableLibraryService: Pick<TableLibraryService, 'saveTable' | 'deleteTable' | 'tablePath' | 'writesTableNaming'>
    /** Every file a save writes (a DBML table's relationships files too), to snapshot before it; the DBML plan. */
    & Partial<Pick<TableLibraryService, 'planTableWrites' | 'invalidateCache' | 'applyDbmlBatch' | 'writesTableAsDbml' | 'dbmlHomeOf'>>;
  /** The file operations of the DBML write (a test makes one fail). */
  io?: FileWriteIo;
  /**
   * A file's text for the DBML settle pass: an open document's (unsaved edits
   * included), else the disk's without a byte-order mark; null when there is
   * none. Default: the disk's.
   */
  readText?(filePath: string): string | null;
  /**
   * Those of `filePaths` open with unsaved edits (`dirtyFiles`). Every file
   * the DBML write plans, the settled diagrams included, is checked before the
   * first write; a dirty one refuses with {@link UnsavedFilesRefused}.
   */
  dirtyFiles?(filePaths: readonly string[]): string[];
}

// A file the DBML write would change is open with unsaved edits (it lives with FileWrite, so the library's batch throws it too).
export { UnsavedFilesRefused };

export type NewSubjectAreaWriteResult =
  | {
    ok: true;
    /** The new tables' names, as saved. */
    written: string[];
    /**
     * The existing library tables saved with a new relationship, by name.
     * Their writes were own writes too, so the caller refreshes what shows them.
     */
    changed: string[];
  }
  | {
    ok: false;
    error: unknown;
    /** Every file was put back (true), or some may already have changed. */
    undone: boolean;
    /** The subject area file's own exclusive create failed: its name was taken after it was checked. */
    nameTaken: boolean;
  };

/** Write everything, or nothing. Never throws for a failed write; see the result. */
export async function writeNewSubjectArea(
  write: NewSubjectAreaWrite,
  services: NewSubjectAreaWriteServices,
): Promise<NewSubjectAreaWriteResult> {
  if (subjectAreaStorageOf(write.domainPath) === 'dbml') return writeNewDbmlSubjectArea(write, services);
  const { layerService, tableLibraryService } = services;
  const { domainPath } = write;
  const layerDir = path.dirname(domainPath);
  const written: string[] = [];
  const changed: string[] = [];
  /** The YAML tables this write created (deleted again on failure; the DBML batch's files are put back from `before`). */
  const writtenYaml: string[] = [];
  let domainWritten = false;
  // What each library file held before the write changed it (null: it was
  // not there), to put back on failure.
  const before = new Map<string, string | null>();
  // Asked before any table file lands: the subject area is written in the naming the project writes (#182).
  const tableNaming = tableLibraryService.writesTableNaming();
  // Folders the write creates, removed again if it fails (a new project's layers.json with them).
  const semanticRoot = path.join(write.workspaceRoot, write.semanticDir);
  const createdRoot = !fs.existsSync(semanticRoot);
  const createdLayerDir = !fs.existsSync(layerDir);
  try {
    if (createdRoot) {
      await layerService.saveConfig(layerService.getAllLayers());
    }
    fs.mkdirSync(layerDir, { recursive: true });

    // The DBML tables, new and changed, are one batch (§2.6): one plan, one
    // settle, one all-or-nothing write. Each file it wrote is put back on failure.
    const isDbml = (t: SemanticTable): boolean => !!tableLibraryService.applyDbmlBatch && !!tableLibraryService.writesTableAsDbml?.(t.name);
    const dbmlNew = write.newTables.filter(isDbml);
    const dbmlChanged = write.changedTables.filter((t) => !write.newTables.includes(t) && isDbml(t));
    for (const table of write.newTables) {
      if (dbmlNew.includes(table)) continue;
      tableLibraryService.saveTable(table, write.folder);
      written.push(table.name);
      writtenYaml.push(table.name);
    }
    if (dbmlNew.length > 0 || dbmlChanged.length > 0) {
      const batch = tableLibraryService.applyDbmlBatch!({
        ops: {
          // New tables and changed ones are told apart (D-4): a new one is never an edit of a namesake.
          save: [...dbmlNew.map((model) => newTableSave(model, write.sampleData)), ...dbmlChanged.map((model) => ({ model }))],
          ...(tableLibraryService.dbmlHomeOf ? { newTableHome: tableLibraryService.dbmlHomeOf(write.folder) } : {}),
        },
        ...(services.dirtyFiles ? { dirtyFiles: services.dirtyFiles } : {}),
      });
      for (const [filePath, text] of batch.before) if (!before.has(filePath)) before.set(filePath, text);
      written.push(...dbmlNew.map((t) => t.name));
      changed.push(...dbmlChanged.map((t) => t.name));
    }

    fs.writeFileSync(domainPath, write.documentText(tableNaming), { encoding: 'utf-8', flag: 'wx' });
    domainWritten = true;
    ownWrites.recordWrite(domainPath);
    // Existing library tables that gained a relationship, once the subject area is on disk.
    for (const table of write.changedTables) {
      if (write.newTables.includes(table) || dbmlChanged.includes(table)) continue;
      // A DBML table's save also writes the relationships files holding its
      // Refs: snapshot every file the save plans.
      const paths = tableLibraryService.planTableWrites
        ? tableLibraryService.planTableWrites({ save: [{ model: table }] }).writes.map((w) => w.path)
        : [tableLibraryService.tablePath(table.name)];
      for (const filePath of paths) {
        if (before.has(filePath)) continue;
        before.set(filePath, fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : null);
      }
      tableLibraryService.saveTable(table);
      changed.push(table.name);
    }
  } catch (error) {
    // Leave nothing behind: no orphan table files, no subject area naming
    // tables that were just removed, no library file half way through.
    let undone = true;
    for (const name of writtenYaml) {
      try { tableLibraryService.deleteTable(name); } catch { undone = false; }
    }
    if (domainWritten) {
      try { fs.unlinkSync(domainPath); ownWrites.recordDelete(domainPath); } catch { undone = false; }
    }
    for (const [filePath, text] of before) {
      try {
        if (text !== null) {
          fs.writeFileSync(filePath, text, 'utf-8');
          ownWrites.recordWrite(filePath);
        } else if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
          ownWrites.recordDelete(filePath);
        }
      } catch { undone = false; }
    }
    if (before.size > 0) tableLibraryService.invalidateCache?.();
    if (undone && createdRoot) {
      try { fs.rmSync(semanticRoot, { recursive: true, force: true }); } catch { undone = false; }
    } else if (undone && createdLayerDir) {
      try { fs.rmdirSync(layerDir); } catch { /* not empty, or never made: leave it */ }
    }
    // EEXIST from the subject area's own exclusive write: the name was taken since it was checked.
    const nameTaken = !domainWritten && !!error && typeof error === 'object' && 'code' in error
      && error.code === 'EEXIST' && failedPath(error) === domainPath;
    return { ok: false, error, undone, nameTaken };
  }
  return { ok: true, written, changed };
}

/**
 * {@link writeNewSubjectArea} for a `.dbml` diagram (`<layer>/diagrams/<name>.dbml`,
 * §2.8): every table file (in `<layer>/tables/<schema>/`), relationships
 * file, the diagram (its positions and sticky-note boxes in its Project's
 * `erd_layout`), the settle re-render of other DBML diagrams and, when this
 * write starts the project, its `README.md`: ONE library batch
 * (`applyDbmlBatch`: one plan, one settle, one all-or-nothing write; new
 * files with `wx`).
 */
async function writeNewDbmlSubjectArea(
  write: NewSubjectAreaWrite,
  services: NewSubjectAreaWriteServices,
): Promise<NewSubjectAreaWriteResult> {
  const { layerService, tableLibraryService } = services;
  const { domainPath } = write;
  const semanticRoot = path.join(write.workspaceRoot, write.semanticDir);
  const createdRoot = !fs.existsSync(semanticRoot);
  const changedNames = write.changedTables.filter((t) => !write.newTables.includes(t)).map((t) => t.name);
  const rel = path.relative(semanticRoot, domainPath).split(path.sep).join('/');
  /** Every file was put back; the folder this write made goes with them. */
  const removeCreatedRoot = (): boolean => {
    if (!createdRoot) return true;
    try {
      fs.rmSync(semanticRoot, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  };
  let planned = false;
  try {
    if (createdRoot) await layerService.saveConfig(layerService.getAllLayers());
    if (!tableLibraryService.applyDbmlBatch) throw new Error('A DBML diagram needs the library planner.');
    // New tables go in the diagram's layer, its name as the schema (§2.4), unless they bring their own.
    const layer = diagramPathOf(rel)?.layer ?? write.folder;
    const saves = [
      ...write.newTables.map((model) => newTableSave(model, write.sampleData)),
      ...write.changedTables.filter((t) => !write.newTables.includes(t)).map((model) => {
        const from = write.changedTableIds?.get(model);
        return from !== undefined ? { model, from } : { model };
      }),
    ];
    const diagramWrites = (plan: DbmlLibraryWritePlan): FileWrite[] => {
      planned = true;
      const doc = write.document?.() ?? {};
      const logical = (doc.logical ?? {}) as { models?: unknown };
      const names = Array.isArray(logical.models) ? (logical.models as unknown[]).filter((m): m is string => typeof m === 'string') : [];
      // A table this plan created is the member of its name (or `<schema>.<name>`), not a namesake the
      // library already had in another schema folder: found by the file the plan made.
      const createdAt = new Map<string, string>();
      plan.createdTables.forEach((created, i) => {
        const at = plan.createdTablePaths?.[i];
        if (at !== undefined) createdAt.set(created.toLowerCase(), createdAt.has(created.toLowerCase()) ? '' : at);
      });
      const tableOf = (name: string): ReturnType<DbmlLibraryWritePlan['resolveTable']> => {
        const table = plan.resolveTable(name);
        const made = createdAt.get(name.toLowerCase());
        if (!made || table?.path === made) return table;
        const schema = dbmlTreePathOf(made)?.schema;
        const own = schema !== undefined ? plan.resolveTable(`${schema}.${name}`) : undefined;
        return own?.path === made ? own : table;
      };
      // A DBML diagram's members are DBML tables (D20): a `use` line cannot point at a `.yml`.
      const members = names.map((name) => {
        const table = tableOf(name);
        if (!table || table.storage !== 'dbml') {
          throw new DbmlEditRefused(rel, `"${name}" is a YAML table, and a DBML diagram can only hold DBML tables. ${DBML_CONVERT_FIRST_MESSAGE}.`);
        }
        return { name: table.name, reference: table.reference, path: table.path };
      });
      // The document names a table by the plan's name for it (`<schema>.<name>` where the library has its
      // name in another schema folder); the diagram, by what it calls its own members: its name, unless
      // another member shares it. Positions and sticky links follow.
      const diagramRefs = assignTableRefs(members.map((m): TableId => tableIdOfPath(m.path) ?? { schema: '', name: m.name }));
      const respelled = new Map(names.flatMap((name, i) => (name !== diagramRefs[i] ? [[name, diagramRefs[i]] as const] : [])));
      const shown = respelled.size > 0 ? rekeySubjectArea(doc, respelled) : doc;
      const view = (shown.viewConfig ?? {}) as { positions?: Record<string, NodePosition>; annotations?: Annotation[] };
      const text = renderNewSubjectAreaDbml({
        filePath: rel,
        domain: typeof doc.domain === 'string' ? doc.domain : path.basename(domainPath, '.dbml'),
        ...(typeof doc.description === 'string' ? { description: doc.description } : {}),
        ...(typeof doc.modelFolder === 'string' ? { modelFolder: doc.modelFolder } : {}),
        members,
        // By each member's identity (its file), so a namesake's Refs in another schema folder never come along.
        relationshipsFiles: plan.relationshipsImportsFor(members.map((m) => (plan.identities ? tableIdOfPath(m.path) : undefined) ?? m.name), []),
        annotations: Array.isArray(view.annotations) ? view.annotations : [],
        ...(view.positions ? { positions: view.positions } : {}),
      });
      // A project this write starts gets the README that says what the folder is (§1.7).
      const readme = createdRoot ? semanticReadmeCreate(semanticRoot, (p) => fs.existsSync(p), layerService.getAllLayers()) : null;
      return [{ kind: 'create', path: domainPath, text }, ...(readme ? [readme] : [])];
    };
    tableLibraryService.applyDbmlBatch({
      ops: {
        save: saves,
        ...(tableLibraryService.dbmlHomeOf ? { newTableHome: tableLibraryService.dbmlHomeOf(layer) } : {}),
        ...(write.schemaFromSource ? { schemaFromSource: true } : {}),
      },
      exceptDiagrams: [domainPath],
      extraWrites: diagramWrites,
      // Nothing is written under the user's unsaved edits: not a library file,
      // and not another diagram the settle pass re-renders.
      ...(services.dirtyFiles ? { dirtyFiles: services.dirtyFiles } : {}),
      ...(services.readText ? { readText: services.readText } : {}),
      ...(services.io ? { io: services.io } : {}),
    });
  } catch (error) {
    // A refusal before the first write (planned or not) left nothing; a failed write was put back unless it says so.
    const undone = !(error instanceof FileWriteRollbackFailed) && removeCreatedRoot();
    tableLibraryService.invalidateCache?.();
    // The diagram's own exclusive create: the name was taken since it was checked.
    const nameTaken = planned && error instanceof FileWriteExists && path.resolve(error.filePath) === path.resolve(domainPath);
    return { ok: false, error, undone, nameTaken };
  }
  return { ok: true, written: write.newTables.map((t) => t.name), changed: changedNames };
}

/** A write refused because of what is in the user's file, which names file and line. */
export type RefusedWrite = DuplicateKeyWriteRefused | RelationshipsRewriteRefused | TableNamingWriteRefused | DbmlEditRefused;

export function isRefusedWrite(err: unknown): err is RefusedWrite {
  return err instanceof DuplicateKeyWriteRefused || err instanceof RelationshipsRewriteRefused
    || err instanceof TableNamingWriteRefused || err instanceof DbmlEditRefused;
}

/**
 * The sample-rows safety net stopped a DBML write (core's `reason:
 * 'sampleRows'`, #409): a refusal in its words, but ERD Studio's own bug, so
 * every host that shows it offers Send Feedback as well as Open File.
 */
export function isSampleRowsRefusal(err: unknown): err is DbmlEditRefused {
  return err instanceof DbmlEditRefused && err.reason === 'sampleRows';
}

/** Where a refusal points: the file and line to open, when it names them. */
export function refusalLocation(err: RefusedWrite, semanticRoot: string): { filePath: string; line?: number } | undefined {
  if (err instanceof DbmlEditRefused) {
    if (!err.file) return undefined;
    const filePath = path.isAbsolute(err.file) ? err.file : path.join(semanticRoot, ...err.file.split('/'));
    return { filePath, ...(err.line !== undefined ? { line: err.line } : {}) };
  }
  return err.location;
}

/** The sentence that ends every failed write's message. */
export function writeOutcome(undone: boolean, semanticDir: string): string {
  return undone ? 'Nothing was changed.' : `Some files in ${semanticDir}/ may already have changed.`;
}

/**
 * Why a write failed, in words the user can act on, when the environment
 * refused it (a folder they may not write, a full disk); undefined when the
 * failure is ERD Studio's (`classifyWriteFailure` → `'other'`). The folder is
 * named project-relative, never as an absolute path.
 */
export function environmentWriteProblem(err: unknown, workspaceRoot: string, fallbackFolder: string): string | undefined {
  const failure = classifyWriteFailure(err);
  if (failure === 'other') return undefined;
  const failedAt = failedPath(err);
  const folder = failedAt ? projectRelative(workspaceRoot, path.dirname(failedAt)) : fallbackFolder;
  return failure === 'permission'
    ? `ERD Studio isn't allowed to write to ${folder}/. Check the folder's permissions, then try again.`
    : 'the disk is full. Free up some space, then try again.';
}
