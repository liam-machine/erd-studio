/**
 * What Import from dbt (and the canvas's Add Tables from dbt) says and offers
 * when no dbt model can be drawn (#449): a project with no models, or one whose
 * models list no `columns:` in a schema .yml file.
 *
 * `listDraftModels` never lets the catalog make a model drawable, so an old
 * catalog cannot shape a project that documents some of its models. When none
 * is documented the user may choose to: {@link withCatalogColumns} then hands
 * the same flow a copy of the schema yml with the catalog's columns filled in,
 * and everything after it (folders, seeding, relationships, Not drawn) works
 * from that copy unchanged. Only ever on the user's own click.
 *
 * Pure and vscode-free.
 */

import * as path from 'path';

import type { CatalogColumn, CatalogData, CatalogNodeInfo } from '../types/catalog';
import type { ManifestData } from '../types/manifest';
import type { YmlData, YmlModelInfo } from '../types/ymlData';
import { catalogColumnName, disabledModelsOf, folderUnder, rootProjectsOf } from './dbtDraft';
import { normaliseName } from './nameUtils';

/** The dbt project as read, with the model folders of its dbt_project.yml. */
export interface DbtSource {
  ymlData?: YmlData;
  manifest?: ManifestData;
  catalog?: CatalogData;
  modelPaths: readonly string[];
}

/** What a project that has nothing to draw holds. */
export interface DbtNothingToDraw {
  /** The project's own models dbt builds, however they are known. */
  models: number;
  /** How many of them the catalog has columns for. */
  inCatalog: number;
  /** When the catalog was written (ISO 8601), when it says. */
  catalogWritten: string | null;
  /** Models dbt has disabled, when there is no other. */
  disabled: number;
}

/**
 * The project's own models that dbt builds, by normalised name: every schema
 * yml entry, every `.sql` / `.py` file under the model folders, and every
 * manifest model of this project (an installed package's are not counted);
 * and how many more of its own dbt has disabled.
 * Unlike `modelsWithoutColumns`, a source file counts whether or not there is
 * a manifest: a manifest from before the model was written does not know it.
 */
function projectModels(source: DbtSource): { models: Map<string, string>; disabled: number } {
  const { ymlData, manifest, modelPaths } = source;
  const all = new Map<string, string>();
  const add = (name: string): void => { if (!all.has(normaliseName(name))) all.set(normaliseName(name), name); };
  for (const m of ymlData?.models.values() ?? []) add(m.name);
  const rootProjects = rootProjectsOf(ymlData, manifest);
  for (const m of manifest?.models.values() ?? []) {
    // With the project's files read, a manifest model of no project they belong to is a package's.
    if (!ymlData || rootProjects.has(m.projectName)) add(m.name);
  }
  for (const file of ymlData?.sourceFiles?.values() ?? []) {
    if (/\.(sql|py)$/i.test(file) && folderUnder(file, modelPaths) !== null) add(path.posix.basename(file).replace(/\.(sql|py)$/i, ''));
  }
  const off = disabledModelsOf(ymlData, manifest);
  const models = new Map([...all].filter(([key]) => !off.has(key)));
  // Never `off.size`: the manifest lists an installed package's disabled models too.
  return { models, disabled: all.size - models.size };
}

/** A catalog node's columns worth drawing: named, each name once. */
function namedColumns(node: CatalogNodeInfo): CatalogColumn[] {
  const seen = new Set<string>();
  return node.columns.filter((c) => {
    const key = normaliseName(c.name);
    if (!c.name.trim() || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The catalog's node for a model, only when it is surely that model's: by the
 * manifest's `unique_id`, or by name when the manifest does not know the model
 * and no seed, snapshot or package model shares its name.
 */
function catalogModelNode(key: string, manifest: ManifestData | undefined, catalog: CatalogData): CatalogNodeInfo | undefined {
  const man = [...(manifest?.models.values() ?? [])].find((m) => normaliseName(m.name) === key);
  if (man) {
    const node = catalog.byUniqueId.get(man.uniqueId);
    return node?.resourceType === 'model' ? node : undefined;
  }
  const node = catalog.byName.get(key);
  if (node?.resourceType !== 'model') return undefined;
  const owner = (n: CatalogNodeInfo): string => `${n.resourceType}.${n.uniqueId.split('.')[1]}`;
  const shared = [...catalog.byUniqueId.values()].some((n) => normaliseName(n.name) === key && owner(n) !== owner(node));
  return shared ? undefined : node;
}

/** The project's models that list no columns and the catalog has some for, by normalised name. */
function catalogColumnsOf(source: DbtSource): Map<string, { name: string; columns: CatalogColumn[] }> {
  const { ymlData, manifest, catalog } = source;
  const out = new Map<string, { name: string; columns: CatalogColumn[] }>();
  if (!ymlData || !catalog) return out;
  const declared = new Set<string>();
  for (const m of ymlData.models.values()) if (m.columns.length > 0) declared.add(normaliseName(m.name));
  for (const m of manifest?.models.values() ?? []) if (m.columns.length > 0) declared.add(normaliseName(m.name));
  for (const [key, name] of projectModels(source).models) {
    if (declared.has(key)) continue;
    const node = catalogModelNode(key, manifest, catalog);
    const columns = node ? namedColumns(node) : [];
    if (columns.length > 0) out.set(key, { name, columns });
  }
  return out;
}

/** What a project whose `listDraftModels` is empty holds, for the message and its buttons. */
export function nothingToDraw(source: DbtSource): DbtNothingToDraw {
  const { models, disabled } = projectModels(source);
  return {
    models: models.size,
    inCatalog: catalogColumnsOf(source).size,
    catalogWritten: source.catalog?.generatedAt ?? null,
    disabled: models.size === 0 ? disabled : 0,
  };
}

/**
 * The schema yml with the catalog's columns filled in for each model that lists
 * none: a copy (the services cache what they read), in warehouse order, spelled
 * as `seedTableFromDbt` spells a column only the catalog has. A model that lists
 * its columns is left as it is.
 */
export function withCatalogColumns(source: DbtSource): YmlData | undefined {
  const { ymlData } = source;
  const filled = catalogColumnsOf(source);
  if (!ymlData || filled.size === 0) return ymlData;
  const models = new Map<string, YmlModelInfo>(ymlData.models);
  const entryOf = new Map([...models].map(([name, m]) => [normaliseName(m.name), name]));
  for (const [key, { name, columns }] of filled) {
    const listed = entryOf.get(key);
    const entry: YmlModelInfo = listed !== undefined ? models.get(listed)! : { name, description: '', columns: [], filePath: '', tags: [] };
    models.set(listed ?? name, {
      ...entry,
      columns: columns.map((c) => ({ name: catalogColumnName(c.name), description: c.comment ?? '', dataType: null })),
    });
  }
  return { ...ymlData, models };
}

/** `1 December 2026`, or undefined when the catalog does not say when it was written. */
function writtenOn(iso: string | null): string | undefined {
  const date = iso === null ? undefined : new Date(iso);
  if (!date || Number.isNaN(date.getTime())) return undefined;
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }).format(date);
}

/** `catalog.json (written 1 December 2026)`. */
function catalogFile(iso: string | null): string {
  const date = writtenOn(iso);
  return date ? `catalog.json (written ${date})` : 'catalog.json';
}

/** The sentence for a project with nothing to draw: how many models it has, and why none is drawn. */
export function nothingToDrawMessage(found: DbtNothingToDraw): string {
  if (found.models === 0) {
    return found.disabled > 0
      ? 'Every model in this dbt project is disabled, so there is nothing to import.'
      : 'This dbt project has no models yet, so there is nothing to import.';
  }
  const one = found.models === 1;
  const undocumented = one
    ? 'ERD Studio found 1 dbt model, but it doesn\'t list its columns in a schema .yml file'
    : `ERD Studio found ${found.models} dbt models, but none lists its columns in a schema .yml file`;
  if (found.inCatalog > 0) {
    const which = one ? 'it' : found.inCatalog === found.models ? 'all of them' : `${found.inCatalog} of them`;
    return `${undocumented}. ${catalogFile(found.catalogWritten)} has the warehouse's columns for ${which}, so you can draw from that instead.`;
  }
  return `${undocumented}, so there is nothing to draw yet. Add columns: under ${one ? 'the model' : 'each model you want'}, `
    + `or run dbt docs generate once dbt has built ${one ? 'it' : 'them'}, then try again.`;
}

/** The draft's own line when its columns came from the catalog, so an old one is not taken for the schema files. */
export function catalogColumnsNotice(iso: string | null): string {
  return `Your schema .yml files list no columns, so these come from ${catalogFile(iso)}. Run dbt docs generate to bring it up to date.`;
}
