/**
 * Tests for the runtime payload validators used by SemanticEditorProvider (H21).
 */

import { describe, it, expect } from 'vitest';
import {
  isValidCardinality,
  isValidKeyType,
  isValidTableRole,
  isValidStage,
  validateColumnDef,
  validateColumnDefs,
  validateTableName,
  validateTableNameSafety,
  validateNewDbmlTableName,
  validateAnnotationPositions,
  validateAnnotationUpdate,
  validatePoint,
  validatePositions,
  findDuplicateNames,
  validateAddModelsFromDbtPayload,
  validateAddExistingModelPayload,
  validateAddExistingModelsPayload,
  validateSourcePath,
  validateExtraPairs,
  validateMarkKey,
  validateRelationshipEnds,
  validateOpenModelFilePayload,
  validateDismissManifestHintPayload,
  validateImportEmbeddedTablesPayload,
  validateOpenNotedFilePayload,
  validateAddRelationshipsImportsPayload,
  validateReloadFromDiskPayload,
  validateExportDiagramPayload,
  validateConvertProjectToDbmlPayload,
  validateNoRelationshipsFile,
  validateRelationshipsFileChoice,
} from '../../src/providers/payloadValidation';
import { TABLE_NAME_PATTERN } from '../../src/types/naming';
import { ADD_EXISTING_TABLES_LIMIT } from '../../src/types/messages';

describe('validateModelName', () => {
  // Either case is allowed (issue #93): PascalCase modellers write DimDate.
  it.each(['dim_customer', 'fct_order_2', 'a', 'DimDate', 'D_Date', 'Dim_Customer', 'X', '10_customer', '2024'])('accepts %j', (name) => {
    expect(validateTableName(name)).toBeNull();
  });

  it('accepts a name with surrounding whitespace (callers trim)', () => {
    expect(validateTableName('  dim_customer ')).toBeNull();
  });

  it.each([
    ['../escaped', /path separators/],
    ['sub/dir', /path separators/],
    ['a\\b', /path separators/],
    ['..', /path separators/],
    ['dim-customer', /start with a letter/],
    ['Dim Date', /start with a letter/],
    ['_dim', /start with a letter/],
    ['', /empty/],
    ['   ', /empty/],
  ])('rejects %j', (name, pattern) => {
    expect(validateTableName(name)).toMatch(pattern);
  });

  it('rejects non-string input', () => {
    expect(validateTableName(undefined)).toMatch(/required/);
    expect(validateTableName(42)).toMatch(/required/);
  });

  it('agrees with the shared TABLE_NAME_PATTERN used by the New Model dialog', () => {
    for (const name of ['dim_ok', '1bad', 'Bad', 'DimDate', 'has-dash', 'Has Space']) {
      expect(validateTableName(name) === null).toBe(TABLE_NAME_PATTERN.test(name));
    }
  });
});

describe('validateTableNameSafety', () => {
  // dbt itself permits uppercase and digit-leading model names, so a name
  // discovered in the user's project (Add Existing Model) must not be held to
  // the authoring convention — only to what is safe as a file name.
  it.each(['DimCustomer', '2024_snapshot', 'Fct-Order', 'dim customer', 'dim_customer'])(
    'accepts the legal dbt model name %j',
    (name) => {
      expect(validateTableNameSafety(name)).toBeNull();
    },
  );

  it.each([
    ['../escaped', /path separators/],
    ['sub/dir', /path separators/],
    ['a\\b', /path separators/],
    ['..', /path separators/],
    ['/abs/path', /path separators/],
    ['C:name', /file system path/],
    ['.', /file system path/],
    ['', /empty/],
    ['   ', /empty/],
  ])('rejects the unsafe name %j', (name, pattern) => {
    expect(validateTableNameSafety(name)).toMatch(pattern);
  });

  it('rejects non-string input', () => {
    expect(validateTableNameSafety(undefined)).toMatch(/required/);
    expect(validateTableNameSafety(42)).toMatch(/required/);
  });

  it('is strictly weaker than the authoring check', () => {
    for (const name of ['dim_ok', 'DimCustomer', '1abc', 'has-dash', '../escape', '']) {
      if (validateTableName(name) === null) {
        expect(validateTableNameSafety(name)).toBeNull();
      }
    }
  });
});

describe('validateAnnotationUpdate', () => {
  it('accepts a minimal and a full payload', () => {
    expect(validateAnnotationUpdate({ id: 'a1' })).toBeNull();
    expect(
      validateAnnotationUpdate({
        id: 'a1', text: 'note', color: 'yellow', linkedModel: 'dim_customer', width: 200, height: 120,
      }),
    ).toBeNull();
  });

  it('accepts a null linkedModel (unlink)', () => {
    expect(validateAnnotationUpdate({ id: 'a1', linkedModel: null })).toBeNull();
  });

  it.each([
    [{ id: '' }, /non-empty string/],
    [{ id: 42 }, /non-empty string/],
    [{}, /non-empty string/],
    [{ id: 'a1', text: 3 }, /text must be a string/],
    [{ id: 'a1', color: {} }, /colour must be a string/],
    [{ id: 'a1', linkedModel: 7 }, /linked table/],
    [{ id: 'a1', width: Number.NaN }, /width must be a finite number/],
    [{ id: 'a1', height: Number.POSITIVE_INFINITY }, /height must be a finite number/],
    [{ id: 'a1', width: '200' }, /width must be a finite number/],
  ])('rejects %j', (payload, pattern) => {
    expect(validateAnnotationUpdate(payload)).toMatch(pattern);
  });

  it('rejects non-object input', () => {
    expect(validateAnnotationUpdate(null)).toMatch(/must be an object/);
    expect(validateAnnotationUpdate([])).toMatch(/must be an object/);
  });
});

describe('validateColumnDef / validateColumnDefs', () => {
  it('accepts a well-formed column', () => {
    expect(validateColumnDef({ name: 'id', dataType: 'int', description: '' })).toBeNull();
  });

  it('rejects missing name, bad name, and missing data type', () => {
    expect(validateColumnDef({ name: '', dataType: 'int' })).toMatch(/name is required/);
    expect(validateColumnDef({ name: 'Bad Name', dataType: 'int' })).toMatch(/only letters, numbers, and underscores/);
    expect(validateColumnDef({ name: 'bad-name', dataType: 'int' })).toMatch(/only letters, numbers, and underscores/);
    expect(validateColumnDef({ name: 'id', dataType: '' })).toMatch(/Data type/);
    expect(validateColumnDef(null)).toMatch(/required/);
  });

  it('rejects duplicate column names in a list', () => {
    const error = validateColumnDefs([
      { name: 'name', dataType: 'string' },
      { name: 'is_active', dataType: 'boolean' },
      { name: 'name', dataType: 'string' },
    ]);
    expect(error).toMatch(/Duplicate column name "name"/);
  });

  it('accepts mixed-case column names (issue #93)', () => {
    for (const name of ['DateKey', 'Date', 'D_Date_SK', 'YearMonth', '2nd_line']) {
      expect(validateColumnDef({ name, dataType: 'int' })).toBeNull();
    }
  });

  it('treats column names that differ only in case as duplicates', () => {
    expect(validateColumnDefs([
      { name: 'DateKey', dataType: 'string' },
      { name: 'datekey', dataType: 'string' },
    ])).toMatch(/Duplicate column name "datekey"/);
  });

  it('accepts a list with unique names and rejects non-arrays', () => {
    expect(validateColumnDefs([{ name: 'a', dataType: 'int' }, { name: 'b', dataType: 'int' }])).toBeNull();
    expect(validateColumnDefs([])).toBeNull();
    expect(validateColumnDefs('nope')).toMatch(/list/);
  });

  it('findDuplicateNames ignores blanks and reports each duplicate once', () => {
    expect(findDuplicateNames(['a', '', 'b', 'a', ' a ', 'b', ''])).toEqual(['a', 'b']);
    expect(findDuplicateNames(['x', 'y'])).toEqual([]);
  });

  it('findDuplicateNames ignores case and lists every spelling in a clash', () => {
    // Both rows are flagged, so the New Model dialog outlines each of them.
    expect(findDuplicateNames(['Date', 'DateKey', 'date'])).toEqual(['Date', 'date']);
    expect(findDuplicateNames(['DateKey', 'Date'])).toEqual([]);
  });
});

describe('enumerated value guards', () => {
  it('cardinality', () => {
    expect(isValidCardinality('many-to-one')).toBe(true);
    expect(isValidCardinality('one-to-one')).toBe(true);
    expect(isValidCardinality('many')).toBe(false);
    expect(isValidCardinality(undefined)).toBe(false);
  });

  it('model role', () => {
    expect(isValidTableRole('conformed-dim')).toBe(true);
    expect(isValidTableRole('gold-dim')).toBe(true);
    expect(isValidTableRole('dimension')).toBe(false);
    expect(isValidTableRole(null)).toBe(false);
  });

  it('key type', () => {
    expect(isValidKeyType('PK')).toBe(true);
    expect(isValidKeyType('NK')).toBe(true);
    expect(isValidKeyType('bogus')).toBe(false);
    expect(isValidKeyType(undefined)).toBe(false);
  });

  it('stage', () => {
    expect(isValidStage('logical')).toBe(true);
    expect(isValidStage('physical')).toBe(true);
    expect(isValidStage('conceptual')).toBe(false);
    expect(isValidStage(1)).toBe(false);
  });
});

describe('positions', () => {
  it('validatePoint requires finite numeric coordinates', () => {
    expect(validatePoint({ x: 1, y: 2.5 })).toBeNull();
    expect(validatePoint({ x: NaN, y: 2 })).toMatch(/finite/);
    expect(validatePoint({ x: 1, y: Infinity })).toMatch(/finite/);
    expect(validatePoint({ x: undefined, y: 2 })).toMatch(/finite/);
    expect(validatePoint({ x: '1', y: 2 })).toMatch(/finite/);
    expect(validatePoint(null)).toMatch(/object/);
  });

  it('validatePositions checks every entry', () => {
    expect(validatePositions({ a: { x: 0, y: 0 }, b: { x: -10, y: 300 } })).toBeNull();
    expect(validatePositions({ a: { x: 0, y: 0 }, b: { x: NaN, y: 1 } })).toMatch(/"b"/);
    expect(validatePositions({ '': { x: 0, y: 0 } })).toMatch(/non-empty/);
    expect(validatePositions([])).toMatch(/map/);
    expect(validatePositions(null)).toMatch(/map/);
  });

  it('validateAnnotationPositions returns the list, or an error string (H27)', () => {
    expect(validateAnnotationPositions(undefined)).toEqual([]);
    expect(validateAnnotationPositions(null)).toEqual([]);
    expect(validateAnnotationPositions([{ id: 'n1', x: 1, y: 2 }, { id: 'n2', x: -3.5, y: 0 }])).toEqual([
      { id: 'n1', x: 1, y: 2 },
      { id: 'n2', x: -3.5, y: 0 },
    ]);
    // Extra properties are stripped from the returned entries
    expect(validateAnnotationPositions([{ id: 'n1', x: 1, y: 2, text: 'x' }])).toEqual([{ id: 'n1', x: 1, y: 2 }]);
    expect(validateAnnotationPositions({ id: 'n1', x: 1, y: 2 })).toMatch(/list/);
    expect(validateAnnotationPositions([{ id: '', x: 1, y: 2 }])).toMatch(/non-empty/);
    expect(validateAnnotationPositions([{ x: 1, y: 2 }])).toMatch(/non-empty/);
    expect(validateAnnotationPositions([null])).toMatch(/non-empty/);
    expect(validateAnnotationPositions([{ id: 'n1', x: NaN, y: 2 }])).toMatch(/"n1".*finite/);
    expect(validateAnnotationPositions([{ id: 'n1', x: 1 }])).toMatch(/"n1"/);
  });
});

describe('validateAddExistingModelsPayload', () => {
  it('accepts 1 to ADD_EXISTING_TABLES_LIMIT path-safe names, dbt casing included', () => {
    expect(validateAddExistingModelsPayload({ modelNames: ['fct_sale'] })).toBeNull();
    expect(validateAddExistingModelsPayload({ modelNames: ['SAP_Orders', '2024_events'] })).toBeNull();
    expect(validateAddExistingModelsPayload({ modelNames: Array.from({ length: ADD_EXISTING_TABLES_LIMIT }, (_, i) => `m${i}`) })).toBeNull();
  });

  it.each([undefined, null, [], 'fct_sale', {}, { modelNames: [] }, { modelNames: 'fct_sale' }])('rejects %j', (value) => {
    expect(validateAddExistingModelsPayload(value)).toMatch(/needs a list of table names/);
  });

  it('rejects one name over the limit', () => {
    const names = Array.from({ length: ADD_EXISTING_TABLES_LIMIT + 1 }, (_, i) => `m${i}`);
    expect(validateAddExistingModelsPayload({ modelNames: names })).toMatch(/At most 200/);
  });

  it('rejects a list holding an unsafe or non-string name', () => {
    expect(validateAddExistingModelsPayload({ modelNames: ['fct_sale', '../evil'] })).not.toBeNull();
    expect(validateAddExistingModelsPayload({ modelNames: ['fct_sale', 42] })).not.toBeNull();
  });
});

describe('validateAddModelsFromDbtPayload', () => {
  it('accepts no payload or an empty object', () => {
    expect(validateAddModelsFromDbtPayload(undefined)).toBeNull();
    expect(validateAddModelsFromDbtPayload({})).toBeNull();
  });

  it.each([null, 'x', 3, [], { modelNames: ['a'] }])('rejects %j', (value) => {
    expect(validateAddModelsFromDbtPayload(value)).toMatch(/takes no payload/);
  });
});

describe('validateDismissManifestHintPayload (#113)', () => {
  it('accepts no payload or an empty object', () => {
    expect(validateDismissManifestHintPayload(undefined)).toBeNull();
    expect(validateDismissManifestHintPayload({})).toBeNull();
  });

  it.each([null, 'x', 3, [], { forever: true }])('rejects %j', (value) => {
    expect(validateDismissManifestHintPayload(value)).toMatch(/takes no payload/);
  });
});

describe('validateImportEmbeddedTablesPayload (native DBML storage, §2.5)', () => {
  it('accepts no payload or an empty object', () => {
    expect(validateImportEmbeddedTablesPayload(undefined)).toBeNull();
    expect(validateImportEmbeddedTablesPayload({})).toBeNull();
  });

  it.each([null, 'x', 3, [], { file: '/etc/passwd' }])('rejects %j', (value) => {
    expect(validateImportEmbeddedTablesPayload(value)).toMatch(/takes no payload/);
  });
});

describe('the "not shown" strip\'s messages', () => {
  it('openNotedFile: a relative path inside the workspace folder, and an optional positive line', () => {
    expect(validateOpenNotedFilePayload({ file: '.erd-studio/gold/relationships/gold.dbml' })).toBeNull();
    expect(validateOpenNotedFilePayload({ file: '.erd-studio/gold/tables/gold/fct_order.dbml', line: 12 })).toBeNull();
  });

  it.each([undefined, null, 'x', [], {}, { file: '' }, { file: 3 }, { file: 'a'.repeat(1025) }])('openNotedFile rejects %j: no file', (value) => {
    expect(validateOpenNotedFilePayload(value)).toBe('Opening a file needs the file to open.');
  });

  it.each(['/etc/passwd', '../outside.dbml', '.erd-studio/../../x', 'C:/x.dbml', 'a\\b.dbml', 'a//b.dbml', 'a/\0b'])('openNotedFile rejects %j: not inside the project', (file) => {
    expect(validateOpenNotedFilePayload({ file })).toBe('That file is not inside this project.');
  });

  it.each([0, -1, 1.5, '3', null])('openNotedFile rejects line %j', (line) => {
    expect(validateOpenNotedFilePayload({ file: 'a/b.dbml', line })).toBe('The line to open must be a positive whole number.');
  });

  it('addRelationshipsImports and reloadFromDisk carry nothing', () => {
    for (const validate of [validateAddRelationshipsImportsPayload, validateReloadFromDiskPayload]) {
      expect(validate(undefined)).toBeNull();
      expect(validate({})).toBeNull();
      for (const value of [null, 'x', 3, [], { file: 'gold/relationships/other.dbml' }]) {
        expect(validate(value)).toMatch(/takes no payload/);
      }
    }
  });
});

describe('validateExportDiagramPayload', () => {
  it('accepts no payload or an empty object', () => {
    expect(validateExportDiagramPayload(undefined)).toBeNull();
    expect(validateExportDiagramPayload({})).toBeNull();
  });

  it.each([null, 'dbml', 3, [], { format: 'dbml' }])('rejects %j', (value) => {
    expect(validateExportDiagramPayload(value)).toMatch(/takes no payload/);
  });
});

describe('validateConvertProjectToDbmlPayload (the canvas information button, #305)', () => {
  it('accepts no payload or an empty object', () => {
    expect(validateConvertProjectToDbmlPayload(undefined)).toBeNull();
    expect(validateConvertProjectToDbmlPayload({})).toBeNull();
  });

  it.each([null, 'convert', 3, [], { path: '/etc' }, { confirmed: true }])('rejects %j', (value) => {
    expect(validateConvertProjectToDbmlPayload(value)).toBe('Converting the project to DBML takes no payload.');
  });
});

describe('validateOpenModelFilePayload', () => {
  it('accepts a path-safe model name, including one dbt allows but the authoring rule does not', () => {
    expect(validateOpenModelFilePayload({ modelName: 'dim_customer' })).toBeNull();
    expect(validateOpenModelFilePayload({ modelName: 'Stg_Orders' })).toBeNull();
  });

  it.each([
    [undefined, /needs a table name/],
    [null, /needs a table name/],
    ['dim_customer', /needs a table name/],
    [[], /needs a table name/],
    [{}, /required/],
    [{ modelName: '' }, /empty/],
    [{ modelName: '../etc/passwd' }, /path separators/],
    [{ modelName: 'C:evil' }, /file system path/],
  ])('rejects %j', (value, message) => {
    expect(validateOpenModelFilePayload(value)).toMatch(message);
  });
});

describe('validateMarkKey — the key to mark is one end of the link (#133 L1)', () => {
  const link = { fromModel: 'fct_order', fromColumn: 'customer_id', toModel: 'dim_customer', toColumn: 'customer_id' };
  const ERR = 'the key to mark must be one end of the relationship.';
  it('accepts no key, or either end by its model and columns, without case', () => {
    expect(validateMarkKey(undefined, link)).toBeNull();
    expect(validateMarkKey({ model: 'dim_customer', columns: ['customer_id'] }, link)).toBeNull();
    expect(validateMarkKey({ model: 'FCT_ORDER', columns: ['Customer_ID'] }, link)).toBeNull();
  });
  it('refuses anything else', () => {
    for (const bad of [
      null, 'dim_customer', [], { model: 'dim_customer' }, { model: 'dim_customer', columns: [] },
      { model: 'dim_customer', columns: ['other'] }, { model: 'dim_date', columns: ['customer_id'] },
      { model: 'dim_customer', columns: ['customer_id', 'customer_id'] }, { model: 'dim_customer', columns: ['bad name'] },
      { model: 7, columns: ['customer_id'] }, { model: 'dim_customer', columns: Array(9).fill('customer_id') },
    ]) expect(validateMarkKey(bad, link)).toBe(ERR);
  });
  it('a self-reference: either end, decided by the columns', () => {
    const self = { fromModel: 'employee', fromColumn: 'manager_id', toModel: 'employee', toColumn: 'employee_id' };
    expect(validateMarkKey({ model: 'employee', columns: ['employee_id'] }, self)).toBeNull();
    expect(validateMarkKey({ model: 'employee', columns: ['manager_id'] }, self)).toBeNull();
    expect(validateMarkKey({ model: 'employee', columns: ['name'] }, self)).toBe(ERR);
  });
});

describe('validateRelationshipEnds — a column can\'t point at itself (#133 L3)', () => {
  it('allows a self-reference between two columns, refuses one column at both ends (without case)', () => {
    expect(validateRelationshipEnds({ fromModel: 'employee', fromColumn: 'manager_id', toModel: 'employee', toColumn: 'employee_id' })).toBeNull();
    expect(validateRelationshipEnds({ fromModel: 'employee', fromColumn: 'manager_id', toModel: 'Employee', toColumn: 'MANAGER_ID' }))
      .toBe("a column can't point at itself.");
    expect(validateRelationshipEnds({ fromModel: 'a', fromColumn: 'k', toModel: 'b', toColumn: 'k' })).toBeNull();
  });
});

describe('validateExtraPairs — a composite key\'s other column pairs (#133 L2)', () => {
  const link = { fromModel: 'pit', fromColumn: 'hk', toModel: 'sat', toColumn: 'hk', cardinality: 'many-to-one' };
  it('accepts none, or valid distinct pairs', () => {
    expect(validateExtraPairs(undefined, link)).toBeNull();
    expect(validateExtraPairs([], link)).toBeNull();
    expect(validateExtraPairs([{ fromColumn: 'as_of', toColumn: 'load_date' }], link)).toBeNull();
  });
  it('refuses too many pairs, bad names, a column used twice (without case), and many-to-many', () => {
    expect(validateExtraPairs(Array.from({ length: 8 }, (_, i) => ({ fromColumn: `a${i}`, toColumn: `b${i}` })), link)).toMatch(/at most 8/);
    expect(validateExtraPairs([{ fromColumn: 'bad name', toColumn: 'x' }], link)).toMatch(/valid column names/);
    expect(validateExtraPairs('x', link)).toMatch(/at most 8/);
    expect(validateExtraPairs([{ fromColumn: 'HK', toColumn: 'load_date' }], link)).toMatch(/used twice/);
    expect(validateExtraPairs([{ fromColumn: 'as_of', toColumn: 'Hk' }], link)).toMatch(/used twice/);
    expect(validateExtraPairs([{ fromColumn: 'as_of', toColumn: 'load_date' }], { ...link, cardinality: 'many-to-many' })).toMatch(/many-to-many/);
  });
  it('markKey and the self-reference check read every pair', () => {
    const composite = { ...link, extraPairs: [{ fromColumn: 'as_of', toColumn: 'load_date' }] };
    expect(validateMarkKey({ model: 'sat', columns: ['load_date', 'HK'] }, composite)).toBeNull();
    expect(validateMarkKey({ model: 'sat', columns: ['hk'] }, composite)).not.toBeNull();
    expect(validateRelationshipEnds({ ...composite, toModel: 'pit', extraPairs: [{ fromColumn: 'as_of', toColumn: 'AS_OF' }] })).toBe("a column can't point at itself.");
  });
});

describe('validateNewDbmlTableName (the layer-first tree reserves no table name)', () => {
  it('keeps the path-safety rule only: `_relationships` is an ordinary name', () => {
    expect(validateNewDbmlTableName('_relationships')).toBeNull();
    expect(validateNewDbmlTableName('_Relationships')).toBeNull();
    expect(validateNewDbmlTableName('dim_customer')).toBeNull();
    expect(validateNewDbmlTableName('../x')).toBe(validateTableNameSafety('../x'));
    expect(validateNewDbmlTableName('')).not.toBeNull();
  });
});

describe("validateRelationshipsFileChoice — New Relationship's \"Stored in\" (DBML)", () => {
  it('absent, or a relationships file relative to the semantic dir, passes', () => {
    expect(validateRelationshipsFileChoice(undefined)).toBeNull();
    expect(validateRelationshipsFileChoice('marts/relationships/marketing.dbml')).toBeNull();
    expect(validateRelationshipsFileChoice('gold/relationships/gold.dbml')).toBeNull();
  });

  it('refuses anything that is not text, or too long', () => {
    for (const value of [null, 42, {}, [], '', `gold/relationships/${'x'.repeat(1100)}.dbml`]) {
      expect(validateRelationshipsFileChoice(value)).toBe("the relationships file must be a path inside the project's ERD Studio folder.");
    }
  });

  it('refuses a path that could leave the semantic dir, or is not written plainly', () => {
    for (const value of [
      '../outside/relationships/x.dbml', 'gold/relationships/../relationships/x.dbml', './gold/relationships/x.dbml',
      '/abs/gold/relationships/x.dbml', 'C:/gold/relationships/x.dbml', 'gold\\relationships\\x.dbml', 'gold//relationships/x.dbml',
      'gold/relationships/x.dbml\u0000',
    ]) {
      expect(validateRelationshipsFileChoice(value)).toBe(`"${value}" is not a path inside the project's ERD Studio folder.`);
    }
  });

  it('refuses a path that is not a relationships file', () => {
    for (const value of ['gold/tables/gold/fct_order.dbml', 'gold/diagrams/sales.dbml', 'gold/relationships/x.DBML', 'gold/relationships/x.yml', 'tables/relationships/x.dbml', 'gold/relationships/sub/x.dbml', 'layers.json']) {
      expect(validateRelationshipsFileChoice(value)).toBe(`"${value}" is not a relationships file (<layer>/relationships/<name>.dbml).`);
    }
  });
});

describe('validateNoRelationshipsFile — an edit keeps its relationship where it is', () => {
  it('refuses an editRelationship payload that names a relationships file', () => {
    expect(validateNoRelationshipsFile({ fromModel: 'a', relationshipsFile: 'gold/relationships/gold.dbml' }))
      .toBe('an existing relationship stays in the file that holds it; a relationships file can be chosen only for a new one.');
    expect(validateNoRelationshipsFile({ fromModel: 'a' })).toBeNull();
    expect(validateNoRelationshipsFile({ fromModel: 'a', relationshipsFile: undefined })).toBeNull();
    expect(validateNoRelationshipsFile(undefined)).toBeNull();
  });
});

describe('context fields: updateModelRationale and openFieldsFile payloads', async () => {
  const { RATIONALE_FIELD_KEYS, TABLE_ROLE_VALUES } = await import('@erd-studio/core');
  const { TABLE_ROLES, validateOpenFieldsFilePayload, validateRationalePayload } = await import('../../src/providers/payloadValidation');

  it('accepts every catalogue rationale key, text or null (clear), and an empty patch', () => {
    for (const key of RATIONALE_FIELD_KEYS) {
      expect(validateRationalePayload({ modelName: 'dim', rationale: { [key]: 'text' } }), key).toBeNull();
      expect(validateRationalePayload({ modelName: 'dim', rationale: { [key]: '' } }), key).toBeNull();
      expect(validateRationalePayload({ modelName: 'dim', rationale: { [key]: null } }), key).toBeNull();
    }
    expect(validateRationalePayload({ modelName: 'dim', rationale: {} })).toBeNull();
  });

  it.each([
    [undefined, 'Missing payload.'],
    [null, 'Missing payload.'],
    [[], 'Missing payload.'],
    [{ rationale: { purpose: 'x' } }, 'Table name is required.'],
    [{ modelName: '../x', rationale: { purpose: 'x' } }, 'Table name cannot contain path separators.'],
    [{ modelName: 'dim', rationale: 'after' }, 'The fields to change must be an object.'],
    [{ modelName: 'dim', rationale: ['purpose'] }, 'The fields to change must be an object.'],
    [{ modelName: 'dim' }, 'The fields to change must be an object.'],
    [{ modelName: 'dim', rationale: { notes: 'x' } }, '"notes" is not a built-in text field.'],
    [{ modelName: 'dim', rationale: { open_questions: 'x' } }, '"open_questions" is not a built-in text field.'],
    [{ modelName: 'dim', rationale: JSON.parse('{"__proto__": "x"}') }, '"__proto__" is not a built-in text field.'],
    [{ modelName: 'dim', rationale: { openQuestions: 7 } }, 'Value of "open_questions" must be text.'],
    [{ modelName: 'dim', rationale: { purpose: { a: 1 } } }, 'Value of "purpose" must be text.'],
  ])('refuses %j', (payload, message) => {
    expect(validateRationalePayload(payload)).toBe(message);
  });

  it('openFieldsFile takes no payload', () => {
    expect(validateOpenFieldsFilePayload(undefined)).toBeNull();
    expect(validateOpenFieldsFilePayload({})).toBeNull();
    for (const bad of [null, [], 'x', { path: '/etc' }]) {
      expect(validateOpenFieldsFilePayload(bad)).toBe('Customise fields takes no payload.');
    }
  });

  it('the table roles are core\'s one list (the Table role field\'s choices)', () => {
    expect(TABLE_ROLES).toEqual(TABLE_ROLE_VALUES);
  });
});

describe('a table named by its file (sourcePath, sourcePaths)', () => {
  it('accepts a project-relative path, alone or one per name (empty for a row with none)', () => {
    expect(validateSourcePath('.erd-studio/bronze/tables/ccc/addresse.dbml')).toBeNull();
    expect(validateAddExistingModelPayload({ modelName: 'addresse', sourcePath: '.erd-studio/bronze/tables/ccc/addresse.dbml' })).toBeNull();
    expect(validateAddExistingModelPayload({ modelName: 'addresse' })).toBeNull();
    expect(validateAddExistingModelsPayload({ modelNames: ['addresse', 'stg_x'], sourcePaths: ['.erd-studio/bronze/tables/ccc/addresse.dbml', ''] })).toBeNull();
  });

  it('refuses an absolute path, one that leaves the project, a second line, text that is not a string, and a list of the wrong length', () => {
    expect(validateSourcePath('/etc/passwd')).toMatch(/relative to the project/);
    expect(validateSourcePath('C:/x.dbml')).toMatch(/relative to the project/);
    expect(validateSourcePath('\\\\server\\share\\x.dbml')).toMatch(/relative to the project/);
    expect(validateSourcePath('.erd-studio/../../x.dbml')).toMatch(/inside the project/);
    expect(validateSourcePath('a.dbml\nb')).toMatch(/one line/);
    expect(validateSourcePath(42)).toMatch(/text/);
    expect(validateSourcePath('x'.repeat(2000))).toMatch(/at most/);
    expect(validateAddExistingModelPayload({ modelName: 'addresse', sourcePath: '/abs.dbml' })).toMatch(/relative/);
    expect(validateAddExistingModelPayload({ modelName: '../x' })).not.toBeNull();
    expect(validateAddExistingModelsPayload({ modelNames: ['a', 'b'], sourcePaths: ['a.dbml'] })).toMatch(/Each table/);
    expect(validateAddExistingModelsPayload({ modelNames: ['a'], sourcePaths: ['../a.dbml'] })).toMatch(/inside/);
  });
});

describe("Compare's two messages", async () => {
  const { validateApplyCompareChangesPayload, validateRequestDbtChangesPayload } = await import('../../src/providers/payloadValidation');

  it('takes a known kind or destination and at least one difference', () => {
    expect(validateApplyCompareChangesPayload({ kind: 'take', keys: ['col:a:b'] })).toBeNull();
    expect(validateRequestDbtChangesPayload({ to: 'codex', keys: ['col:a:b'] })).toBeNull();
    for (const keys of [undefined, [], [''], [1], 'col:a:b']) {
      expect(validateApplyCompareChangesPayload({ kind: 'remove', keys }), String(keys)).toBe('Choose at least one difference.');
      expect(validateRequestDbtChangesPayload({ to: 'read', keys }), String(keys)).toBe('Choose at least one difference.');
    }
    expect(validateApplyCompareChangesPayload({ kind: 'drop', keys: ['a'] })).toBe('Unknown change.');
    expect(validateRequestDbtChangesPayload({ to: 'rm -rf', keys: ['a'] })).toBe('Unknown assistant.');
    expect(validateApplyCompareChangesPayload(undefined)).toBe('Unknown change.');
  });
});
