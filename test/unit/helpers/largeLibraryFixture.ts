/**
 * A large native-DBML library of the shape an imported CRM has, written to a
 * folder for the sidebar's scaling tests. Every name is invented.
 *
 * - `crm` layer, schema `crm`: {@link LargeLibraryOptions.tables} tables
 *   (`entity_0000`, …) of mixed widths: most 13–49 columns, every eleventh
 *   150, every ninety-seventh 600.
 * - `core` layer, schema `core`: six hub tables every entity points at.
 * - ONE relationships file, `crm/relationships/crm.dbml`, with
 *   `refsPerTable` Refs per entity: one to each hub, the rest to other
 *   entities. 2,000 tables × 15 is 30,000 Refs (about 1.7 MB), each hub
 *   pointed at by every entity.
 */
import * as fs from 'fs';
import * as path from 'path';

export const LARGE_LIBRARY_HUBS = ['hub_party', 'hub_ledger', 'hub_region', 'hub_owner', 'hub_unit', 'hub_currency'] as const;

export interface LargeLibraryOptions {
  tables?: number;
  refsPerTable?: number;
}

export interface LargeLibrary {
  /** The project folder (holding `.erd-studio/`). */
  root: string;
  tables: number;
  refs: number;
  /** The one big relationships file. */
  relationshipsFile: string;
  /** The `i`th entity's table file. */
  tableFile(i: number): string;
  entityName(i: number): string;
}

const entityName = (i: number): string => `entity_${String(i).padStart(4, '0')}`;

/** How many columns the `i`th entity has besides its key and its Ref columns. */
function fillerColumns(i: number): number {
  if (i % 97 === 0) return 600;
  if (i % 11 === 0) return 150;
  return 12 + (i % 37);
}

export function writeLargeLibrary(root: string, options: LargeLibraryOptions = {}): LargeLibrary {
  const tables = options.tables ?? 2_000;
  const refsPerTable = options.refsPerTable ?? 15;
  const semantic = path.join(root, '.erd-studio');
  const crmTables = path.join(semantic, 'crm', 'tables', 'crm');
  const coreTables = path.join(semantic, 'core', 'tables', 'core');
  const crmRelationships = path.join(semantic, 'crm', 'relationships');
  for (const dir of [crmTables, coreTables, crmRelationships]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(semantic, 'layers.json'), JSON.stringify({
    schemaVersion: 1,
    layers: [
      { id: 'core', label: 'Core', abbreviation: 'COR', color: '#60a5fa', creatable: true, order: 0 },
      { id: 'crm', label: 'CRM', abbreviation: 'CRM', color: '#a78bfa', creatable: true, order: 1 },
    ],
  }, null, 2));
  for (const hub of LARGE_LIBRARY_HUBS) {
    fs.writeFileSync(path.join(coreTables, `${hub}.dbml`), `Table core.${hub} {\n  id INT [pk]\n  name VARCHAR\n  code VARCHAR\n}\n`);
  }
  const refs: string[] = [];
  for (let i = 0; i < tables; i++) {
    const name = entityName(i);
    const lines = [`Table crm.${name} {`, '  id INT [pk]'];
    for (let r = 0; r < refsPerTable; r++) lines.push(`  ref_${r} INT`);
    for (let c = 0; c < fillerColumns(i); c++) lines.push(`  col_${c} VARCHAR [note: 'Column ${c} of ${name}']`);
    lines.push('}', '');
    fs.writeFileSync(path.join(crmTables, `${name}.dbml`), lines.join('\n'));
    for (let r = 0; r < refsPerTable; r++) {
      const target = r < LARGE_LIBRARY_HUBS.length
        ? `core.${LARGE_LIBRARY_HUBS[r]}`
        : `crm.${entityName((i * 7 + r * 13 + 1) % tables)}`;
      refs.push(`Ref: crm.${name}.ref_${r} > ${target}.id`);
    }
  }
  const relationshipsFile = path.join(crmRelationships, 'crm.dbml');
  fs.writeFileSync(relationshipsFile, `// ERD Studio relationships: Refs only.\n${refs.join('\n')}\n`);
  return {
    root,
    tables: tables + LARGE_LIBRARY_HUBS.length,
    refs: refs.length,
    relationshipsFile,
    tableFile: (i) => path.join(crmTables, `${entityName(i)}.dbml`),
    entityName,
  };
}
