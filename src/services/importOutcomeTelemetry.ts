/**
 * How each import ended, and which kinds of loss it met (import telemetry):
 * one fixed key per importer and outcome, one per SQL dialect and outcome,
 * and one per loss-ledger cause class the import's ledger holds. Never a
 * name, path, statement, message or size: a cause key says only that the
 * import met that cause at least once (an event count, never how many
 * tables or columns), and the outcome is decided here from the ledger's
 * outcomes, so only fixed keys leave. A SQL import that met a table defined
 * twice also says what the second definition was (#358,
 * {@link SQL_DUPLICATE_FEATURES}), as fixed flags the converter decided.
 *
 * The outcomes:
 *
 * - `clean` — the source read as written: the ledger has no `problem` and
 *   no `repaired` entry (fidelity notes, `lost` / `changed` / `skipped`,
 *   are counted by their cause keys, not here).
 * - `repaired` — everything read, but only after the repair ladder
 *   rewrote something (a `repaired` entry, and no `problem`).
 * - `partial` — something could not be read at all (a `problem` entry: a
 *   table, statement or file left out), and the rest imported.
 * - `failed` — the import started on a source and brought nothing in: the
 *   source did not read or held nothing to import, an input limit, or a
 *   failure of ours. Never the automatic draft's quiet early end (that is
 *   `draftDrop*`), a project stop (`importStop*`) or a cancel.
 * - `cancelled` — the user stopped an import while it was reading the
 *   source (Import SQL DDL's progress notification): before it read a
 *   table, or after, when the draft holds what it had read. A closed picker
 *   or a discarded draft keeps its own keys.
 * - `timedOut` — the import's time limit (`erdStudio.import.timeLimitSeconds`)
 *   stopped it while it was reading, with or without tables read.
 *
 * `clean`, `repaired` and `partial` are counted once per plan an import
 * builds (its draft, or the dry run without one): never on a redraw of the
 * same draft; Change options… and Try Again build a new plan, so they count
 * again. A stopped reading that imported what it read is counted the same
 * way, its ledger making it `cancelled` / `timedOut` ({@link ledgerImportOutcome});
 * one stopped before it read a table is counted where Import SQL DDL ends
 * (`stoppedBeforeATable`), with the stopped reading's ledger.
 *
 * One import is one outcome: each run counts through one {@link importOutcomeOnce}
 * counter, and a redraw of a draft already counted counts nothing, whatever
 * then happens to it.
 *
 * vscode-free and pure: the commands call {@link recordImportOutcome} with
 * `telemetry.featureQuiet` (off the onboarding trail, like the draft quality
 * flags), so a failure to work the keys out never reaches the import.
 *
 * Adding a ledger cause (`LedgerCause` in `importLedger.ts`) fails the
 * compile here until it has a key: append `importCause<Cause>` to FEATURES
 * in `telemetryPayload.ts` and `telemetry/src/index.js` (same order), list it
 * under "Keys added in 2.0.0" in `telemetry/README.md` and in `telemetry.json`,
 * and deploy the Worker before the release (the README test for that list
 * covers the keys up to `draftDropTimeLimit`; a key appended now goes under
 * "Keys added after 2.0.0").
 *
 * An import started from the import guide's Microsoft Fabric card (either of
 * its SQL buttons) also counts `importFabricOutcome<Outcome>`
 * ({@link GUIDE_SOURCE_OUTCOME_FEATURES}), beside the importer's and the
 * dialect's keys, never instead of them: Fabric is read as SQL Server, so
 * without it a Fabric failure could not be told from a SQL Server one. The
 * marker is one fixed literal ({@link IMPORT_GUIDE_SOURCES}) the guide's own
 * button passes; it says which card the import started from, never what was
 * imported. Its keys are listed under "Keys added after 2.0.0" in
 * `telemetry/README.md`.
 */

import type { LedgerCause, LedgerEntry } from './importLedger';
import type { SqlDialect, SqlDuplicateClass } from './sqlDdlModel';
import { FEATURES, type TelemetryFeature } from './telemetryPayload';

/** The importers counted: SQL DDL, a Power BI / Fabric semantic model, a DBML file, a dbt project. */
export type ImportOutcomeImporter = 'sql' | 'powerbi' | 'dbml' | 'dbt';

export type ImportOutcome = 'clean' | 'repaired' | 'partial' | 'failed' | 'cancelled' | 'timedOut';

/**
 * The outcomes a reading's ledger can show: `cancelled` / `timedOut` when the
 * reading stopped early and imported what it had read (the ledger holds its
 * unread statements); `failed` ends an import before it has a ledger to judge.
 */
export type ImportReadOutcome = Exclude<ImportOutcome, 'failed'>;

export const IMPORT_OUTCOMES: readonly ImportOutcome[] = Object.freeze(['clean', 'repaired', 'partial', 'failed', 'cancelled', 'timedOut']);

/**
 * Importer × outcome. The importer tokens are the ones the other import keys
 * use (`draftThinSqlDdl`, `importSemanticModelInvalid`…): `powerbi` is
 * `SemanticModel`. `failed` is `Fail`: a feature key never ends in `Failed`
 * (that suffix is an error code's).
 */
export const IMPORT_OUTCOME_FEATURES: Readonly<Record<ImportOutcomeImporter, Readonly<Record<ImportOutcome, TelemetryFeature>>>> = {
  sql: {
    clean: 'importOutcomeSqlDdlClean',
    repaired: 'importOutcomeSqlDdlRepaired',
    partial: 'importOutcomeSqlDdlPartial',
    failed: 'importOutcomeSqlDdlFail',
    cancelled: 'importOutcomeSqlDdlCancelled',
    timedOut: 'importOutcomeSqlDdlTimedOut',
  },
  powerbi: {
    clean: 'importOutcomeSemanticModelClean',
    repaired: 'importOutcomeSemanticModelRepaired',
    partial: 'importOutcomeSemanticModelPartial',
    failed: 'importOutcomeSemanticModelFail',
    cancelled: 'importOutcomeSemanticModelCancelled',
    timedOut: 'importOutcomeSemanticModelTimedOut',
  },
  dbml: {
    clean: 'importOutcomeDbmlClean',
    repaired: 'importOutcomeDbmlRepaired',
    partial: 'importOutcomeDbmlPartial',
    failed: 'importOutcomeDbmlFail',
    cancelled: 'importOutcomeDbmlCancelled',
    timedOut: 'importOutcomeDbmlTimedOut',
  },
  dbt: {
    clean: 'importOutcomeDbtClean',
    repaired: 'importOutcomeDbtRepaired',
    partial: 'importOutcomeDbtPartial',
    failed: 'importOutcomeDbtFail',
    cancelled: 'importOutcomeDbtCancelled',
    timedOut: 'importOutcomeDbtTimedOut',
  },
};

/**
 * SQL dialect × outcome, beside the SQL importer's own key (only when the
 * import had a dialect). Oracle, BigQuery, Redshift and SQLite have no keys
 * yet: their imports record the importer's outcome only.
 */
export const SQL_DIALECT_OUTCOME_FEATURES: Readonly<Partial<Record<SqlDialect, Readonly<Record<ImportOutcome, TelemetryFeature>>>>> = {
  postgres: {
    clean: 'importSqlOutcomePostgresClean',
    repaired: 'importSqlOutcomePostgresRepaired',
    partial: 'importSqlOutcomePostgresPartial',
    failed: 'importSqlOutcomePostgresFail',
    cancelled: 'importSqlOutcomePostgresCancelled',
    timedOut: 'importSqlOutcomePostgresTimedOut',
  },
  mysql: {
    clean: 'importSqlOutcomeMysqlClean',
    repaired: 'importSqlOutcomeMysqlRepaired',
    partial: 'importSqlOutcomeMysqlPartial',
    failed: 'importSqlOutcomeMysqlFail',
    cancelled: 'importSqlOutcomeMysqlCancelled',
    timedOut: 'importSqlOutcomeMysqlTimedOut',
  },
  sqlserver: {
    clean: 'importSqlOutcomeSqlserverClean',
    repaired: 'importSqlOutcomeSqlserverRepaired',
    partial: 'importSqlOutcomeSqlserverPartial',
    failed: 'importSqlOutcomeSqlserverFail',
    cancelled: 'importSqlOutcomeSqlserverCancelled',
    timedOut: 'importSqlOutcomeSqlserverTimedOut',
  },
  snowflake: {
    clean: 'importSqlOutcomeSnowflakeClean',
    repaired: 'importSqlOutcomeSnowflakeRepaired',
    partial: 'importSqlOutcomeSnowflakePartial',
    failed: 'importSqlOutcomeSnowflakeFail',
    cancelled: 'importSqlOutcomeSnowflakeCancelled',
    timedOut: 'importSqlOutcomeSnowflakeTimedOut',
  },
  databricks: {
    clean: 'importSqlOutcomeDatabricksClean',
    repaired: 'importSqlOutcomeDatabricksRepaired',
    partial: 'importSqlOutcomeDatabricksPartial',
    failed: 'importSqlOutcomeDatabricksFail',
    cancelled: 'importSqlOutcomeDatabricksCancelled',
    timedOut: 'importSqlOutcomeDatabricksTimedOut',
  },
};

/**
 * The import guide cards whose SQL imports are also counted by where they
 * started: Microsoft Fabric only (a Warehouse or a Lakehouse's SQL analytics
 * endpoint, read as SQL Server). `erdStudio.importSqlDdl`'s argument carries
 * it as `{ source }` ({@link importGuideSourceOfImportArg}).
 */
export const IMPORT_GUIDE_SOURCES = ['fabric'] as const;
export type ImportGuideSource = (typeof IMPORT_GUIDE_SOURCES)[number];

/** Guide source × outcome, beside the SQL importer's and the dialect's keys (only when the import started from that card). */
export const GUIDE_SOURCE_OUTCOME_FEATURES: Readonly<Record<ImportGuideSource, Readonly<Record<ImportOutcome, TelemetryFeature>>>> = {
  fabric: {
    clean: 'importFabricOutcomeClean',
    repaired: 'importFabricOutcomeRepaired',
    partial: 'importFabricOutcomePartial',
    failed: 'importFabricOutcomeFail',
    cancelled: 'importFabricOutcomeCancelled',
    timedOut: 'importFabricOutcomeTimedOut',
  },
};

/**
 * The import guide card `erdStudio.importSqlDdl`'s argument says the import
 * started from (`{ dialect: 'sqlserver', source: 'fabric' }`, the Fabric
 * card's SQL buttons): one fixed literal, counted with the import's outcome
 * and used for nothing else. Anything else — no argument, another string, a
 * `{ quick: true }` (a start, never the guide), an array — is undefined.
 */
export function importGuideSourceOfImportArg(arg: unknown): ImportGuideSource | undefined {
  if (typeof arg !== 'object' || arg === null || Array.isArray(arg)) return undefined;
  const { source, quick } = arg as { source?: unknown; quick?: unknown };
  if (quick === true) return undefined;
  return (IMPORT_GUIDE_SOURCES as readonly unknown[]).includes(source) ? source as ImportGuideSource : undefined;
}

/** One key per ledger cause class, in `LedgerCause`'s order (the order they are recorded in). */
export const LEDGER_CAUSE_FEATURES: Readonly<Record<LedgerCause, TelemetryFeature>> = {
  parseError: 'importCauseParseError',
  grammarGap: 'importCauseGrammarGap',
  templatePlaceholder: 'importCauseTemplatePlaceholder',
  unknownType: 'importCauseUnknownType',
  reservedWord: 'importCauseReservedWord',
  trailingOption: 'importCauseTrailingOption',
  unsupportedModifier: 'importCauseUnsupportedModifier',
  proceduralBlock: 'importCauseProceduralBlock',
  notInFiles: 'importCauseNotInFiles',
  droppedLater: 'importCauseDroppedLater',
  noField: 'importCauseNoField',
  notDesign: 'importCauseNotDesign',
  renamed: 'importCauseRenamed',
  normalised: 'importCauseNormalised',
  inferred: 'importCauseInferred',
  capped: 'importCauseCapped',
  savedOptional: 'importCauseSavedOptional',
  duplicate: 'importCauseDuplicate',
  cancelled: 'importCauseCancelled',
  timeLimit: 'importCauseTimeLimit',
  other: 'importCauseOther',
};

/**
 * How a reading went, from its ledger alone (see the module comment). A
 * reading the import worker stopped early (a `problem` entry with the cause
 * `timeLimit` or `cancelled`) is `timedOut` / `cancelled`, ahead of
 * `partial`: how it ended says more than what it left out.
 */
export function ledgerImportOutcome(entries: readonly LedgerEntry[]): ImportReadOutcome {
  let repaired = false;
  let partial = false;
  let cancelled = false;
  for (const e of entries) {
    if (!(e.count > 0)) continue;
    if (e.outcome === 'problem') {
      if (e.cause === 'timeLimit') return 'timedOut';
      if (e.cause === 'cancelled') cancelled = true;
      partial = true;
    }
    if (e.outcome === 'repaired') repaired = true;
  }
  return cancelled ? 'cancelled' : partial ? 'partial' : repaired ? 'repaired' : 'clean';
}

/**
 * What a SQL import's tables defined twice were (#358), beside
 * `importCauseDuplicate`: each key at most once per import, in this order.
 * `Same` / `Differs`: a second definition with the kept one's columns, or not
 * (`sameColumns` in `sqlDdlModel.ts`). `DiffersDefaultSchema`: one that
 * differed with both definitions in the dialect's default schema, where a
 * second database's table of the same name lands too (one key, so it cannot
 * be paired with the wrong duplicate across a day). `PartialDuplicateOnly`: a
 * partial import whose every `problem` was a table defined twice, so every
 * table read. Since #418 the same statement again is a `skipped` entry, not a
 * `problem`: it still counts `Same`, and on its own leaves the import Clean.
 */
export const SQL_DUPLICATE_FEATURES = {
  same: 'importDuplicateSame',
  differs: 'importDuplicateDiffers',
  differsDefaultSchema: 'importDuplicateDiffersDefaultSchema',
  partialDuplicateOnly: 'importPartialDuplicateOnly',
} as const satisfies Readonly<Record<string, TelemetryFeature>>;

/** What one import reports: the importer, how it ended (else read from the ledger), its SQL dialect and its ledger. */
export interface ImportOutcomeReport {
  importer: ImportOutcomeImporter;
  /** Omitted: {@link ledgerImportOutcome} of `ledger` (a finished reading). */
  outcome?: ImportOutcome;
  /** SQL only: the dialect the conversion ran with. */
  dialect?: SqlDialect;
  /** SQL only: the import guide card the import started from (Microsoft Fabric's SQL buttons); absent for every other start. */
  guideSource?: ImportGuideSource;
  /** The import's loss ledger, conversion and plan together; its cause classes are counted once each. */
  ledger?: readonly LedgerEntry[];
  /**
   * SQL only: one class per table defined twice (the conversion's `duplicateTable`
   * problems), counted as {@link SQL_DUPLICATE_FEATURES} once the ledger holds the
   * `duplicate` cause. Absent for a stopped reading (it carries no problems).
   */
  duplicates?: readonly SqlDuplicateClass[];
}

/**
 * The keys one import records: its importer and outcome, its dialect and
 * outcome (SQL with a dialect), its guide source and outcome (SQL started
 * from the guide's Fabric card), then one key per cause class its ledger holds,
 * in {@link LEDGER_CAUSE_FEATURES}' order, then what its tables defined twice
 * were ({@link SQL_DUPLICATE_FEATURES}). Each key at most once.
 */
export function importOutcomeFeatures(report: ImportOutcomeReport): TelemetryFeature[] {
  const ledger = report.ledger ?? [];
  const outcome = report.outcome ?? ledgerImportOutcome(ledger);
  const keys: TelemetryFeature[] = [];
  const byImporter = keyIn(keyIn(IMPORT_OUTCOME_FEATURES, report.importer), outcome);
  if (!isFeature(byImporter)) return keys;
  keys.push(byImporter);
  if (report.importer === 'sql' && report.dialect) {
    const byDialect = keyIn(keyIn(SQL_DIALECT_OUTCOME_FEATURES, report.dialect), outcome);
    if (isFeature(byDialect)) keys.push(byDialect);
  }
  if (report.importer === 'sql' && report.guideSource) {
    const bySource = keyIn(keyIn(GUIDE_SOURCE_OUTCOME_FEATURES, report.guideSource), outcome);
    if (isFeature(bySource)) keys.push(bySource);
  }
  const met = new Set<unknown>();
  for (const e of ledger) if (e.count > 0) met.add(e.cause);
  for (const [cause, key] of Object.entries(LEDGER_CAUSE_FEATURES) as Array<[LedgerCause, TelemetryFeature]>) {
    if (met.has(cause)) keys.push(key);
  }
  // Only beside importCauseDuplicate, so a class key always reads with it.
  const duplicates = (report.importer === 'sql' && met.has('duplicate') && Array.isArray(report.duplicates) ? report.duplicates : [])
    .filter((d): d is SqlDuplicateClass => typeof d === 'object' && d !== null);
  if (duplicates.length > 0) {
    if (duplicates.some((d) => d.same === true)) keys.push(SQL_DUPLICATE_FEATURES.same);
    if (duplicates.some((d) => d.same !== true)) keys.push(SQL_DUPLICATE_FEATURES.differs);
    if (duplicates.some((d) => d.same !== true && d.defaultSchema === true)) keys.push(SQL_DUPLICATE_FEATURES.differsDefaultSchema);
    const problems = ledger.filter((e) => e.outcome === 'problem' && e.count > 0);
    if (outcome === 'partial' && problems.every((e) => e.cause === 'duplicate')) keys.push(SQL_DUPLICATE_FEATURES.partialDuplicateOnly);
  }
  return keys;
}

const KNOWN_FEATURES: ReadonlySet<string> = new Set(FEATURES);

/** A table's own entry only: an inherited name (`toString`, `__proto__`) is never a key. */
function keyIn<T>(table: Readonly<Record<string, T>> | undefined, key: unknown): T | undefined {
  return table && typeof key === 'string' && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

/** Only a key FEATURES lists leaves this module. */
function isFeature(key: unknown): key is TelemetryFeature {
  return typeof key === 'string' && KNOWN_FEATURES.has(key);
}

/** Records {@link importOutcomeFeatures} through `record`. Never throws: telemetry never breaks an import. */
export function recordImportOutcome(record: (key: TelemetryFeature) => void, report: ImportOutcomeReport): void {
  try {
    for (const key of importOutcomeFeatures(report)) record(key);
  } catch { /* never reaches the import */ }
}

/** {@link importOutcomeOnce}'s counter: call it with each way the import ended; only the first is counted. */
export interface ImportOutcomeCounter {
  (report: ImportOutcomeReport): void;
  /** Whether the import's outcome is already counted. */
  counted(): boolean;
}

/**
 * One import's outcome, counted once: the first report wins, and every later
 * one (a second cancel, a cancel after the time limit, a throw after the
 * draft was counted) is dropped. The import worker's cancel and time-limit
 * stops report through one of these per import. Never throws.
 */
export function importOutcomeOnce(record: (key: TelemetryFeature) => void): ImportOutcomeCounter {
  let done = false;
  const count = ((report: ImportOutcomeReport): void => {
    if (done) return;
    done = true;
    recordImportOutcome(record, report);
  }) as ImportOutcomeCounter;
  count.counted = () => done;
  return count;
}
