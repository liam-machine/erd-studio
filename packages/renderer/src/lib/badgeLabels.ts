/**
 * badgeLabels — the abbreviations and symbols the canvas stamps on nodes and
 * columns, and the prose that decodes them.
 *
 * These live here rather than in TableNode because the Legend explains exactly
 * this vocabulary. Two copies of "WH means the warehouse catalog" is two things
 * to keep in step, and the legend is precisely the copy nobody edits when the
 * node changes. Both ends import these maps, so a new source or a renamed chip
 * shows up in the legend for free.
 *
 * Pure data — no vscode, no DOM.
 */

import type { PhysicalColumnSource } from '@erd-studio/core';

/**
 * Header chip text for each physical column source. Three letters, because the
 * chip shares a fixed-height header row with the name and the schema badge —
 * the sentence-length explanation lives in the chip's title and in the
 * DetailPanel's "Columns from" row.
 */
export const SOURCE_LABEL: Record<PhysicalColumnSource, string> = {
  catalog: 'WH',
  yml: 'YML',
  manifest: 'DBT',
  file: 'SQL',
};

/** How each source is named in prose (chip tooltip). */
export const SOURCE_PHRASE: Record<PhysicalColumnSource, string> = {
  catalog: 'the warehouse catalog',
  yml: 'your dbt .yml',
  manifest: 'the dbt manifest',
  file: 'the source file only',
};

/**
 * The order the legend lists the sources in: most authoritative first, which is
 * also the order `provenance.columns` arrives in.
 */
export const SOURCE_ORDER: PhysicalColumnSource[] = ['catalog', 'yml', 'manifest', 'file'];

/** One line per source for the legend, saying what having that chip means. */
export const SOURCE_LEGEND_DESC: Record<PhysicalColumnSource, string> = {
  catalog: 'Warehouse catalog — types read back from the database',
  yml: 'Your dbt schema .yml — the types you declared',
  manifest: 'The compiled dbt manifest',
  file: 'A source file only — nothing declares its columns',
};

// ---------------------------------------------------------------------------
// The viewer's words (ErdCanvas outside VS Code)
// ---------------------------------------------------------------------------
//
// A page that embeds the viewer cannot know whether the project it shows uses
// dbt, so the viewer never names it. These are the same sources in neutral
// words; the extension keeps the maps above. Pick with `viewer ? … : …`.

/** Viewer twin of `SOURCE_LABEL`: the manifest chip does not say DBT. */
export const SOURCE_LABEL_NEUTRAL: Record<PhysicalColumnSource, string> = {
  catalog: 'WH',
  yml: 'YML',
  manifest: 'MNF',
  file: 'SQL',
};

/** Viewer twin of `SOURCE_PHRASE`. */
export const SOURCE_PHRASE_NEUTRAL: Record<PhysicalColumnSource, string> = {
  catalog: 'the warehouse catalog',
  yml: 'the schema .yml',
  manifest: 'the compiled manifest',
  file: 'the source file only',
};

/** Viewer twin of `SOURCE_LEGEND_DESC`. */
export const SOURCE_LEGEND_DESC_NEUTRAL: Record<PhysicalColumnSource, string> = {
  catalog: 'Warehouse catalog — types read back from the database',
  yml: 'Schema .yml — the types declared there',
  manifest: 'The compiled project manifest',
  file: 'A source file only — nothing declares its columns',
};

/** Unicode circled numbers for SCD type badges. */
export const SCD_BADGE: Record<number, string> = {
  0: '⓪', // ⓪
  1: '①', // ①
  2: '②', // ②
};

/**
 * What each SCD badge is claiming, for the badge's title. A bare "SCD Type 2"
 * only re-reads the number back to someone who is hovering precisely because
 * the number meant nothing to them.
 */
export const SCD_TITLE: Record<number, string> = {
  0: 'SCD Type 0 — fixed at first load; later changes are ignored',
  1: 'SCD Type 1 — changes overwrite the old value, no history kept',
  2: 'SCD Type 2 — each change opens a new row, history preserved',
};

/** Symbols for additive type badges. */
export const ADDITIVE_BADGE: Record<string, string> = {
  'additive': 'Σ',      // Σ
  'semi-additive': '~',
  'non-additive': '÷',  // ÷
};

/** The same courtesy for the additive symbols. */
export const ADDITIVE_TITLE: Record<string, string> = {
  'additive': 'Additive (Σ) — safe to sum across every dimension',
  'semi-additive': 'Semi-additive (~) — summable across some dimensions, but not over time',
  'non-additive': 'Non-additive (÷) — cannot be summed at all, e.g. a ratio or a rate',
};

// ---------------------------------------------------------------------------
// Relationship edges
// ---------------------------------------------------------------------------

/**
 * What a coloured or dashed edge is claiming during a comparison. The colours
 * alone carry this today, which is unreadable to anyone who has not just read
 * the legend — and invisible to anyone who cannot tell amber from red.
 */
export const DISCREPANCY_PHRASE: Record<'extra' | 'missing' | 'cardinality-mismatch', string> = {
  'extra': 'only in the design, not in dbt',
  'missing': 'only in dbt',
  'cardinality-mismatch': 'its kind differs in dbt',
};

/** What a comparison calls each stage: the design, and dbt. */
export function compareSideName(stage: string | undefined): string {
  return stage === 'logical' ? 'your design' : stage === 'physical' ? 'dbt' : 'the other side';
}

/** The fields of an edge that its hover text is built from. */
export interface EdgeHoverInput {
  fromModel: string;
  fromColumn: string;
  toModel: string;
  toColumn: string;
  cardinality: string;
  role?: string;
  discrepancyStatus?: 'extra' | 'missing' | 'cardinality-mismatch';
  /** A composite foreign key's column pairs (#133 L2). */
  pairs?: ReadonlyArray<{ fromColumn: string; toColumn: string }>;
}

/**
 * Hover text for a relationship line: which columns it joins, its cardinality,
 * and — during a comparison — what its colour is saying. The `*` / `1` glyphs
 * are `pointer-events: none` so the line itself is the only part of an edge
 * that can carry this.
 */
export function edgeHoverText(edge: EdgeHoverInput): string {
  // A composite lists its pairs: `pit (hk, as_of_date) → sat (hk, load_date)`.
  const composite = edge.pairs && edge.pairs.length > 1;
  const ends = composite
    ? `${edge.fromModel} (${edge.pairs!.map((p) => p.fromColumn).join(', ')}) \u2192 ${edge.toModel} (${edge.pairs!.map((p) => p.toColumn).join(', ')})`
    : `${edge.fromModel}.${edge.fromColumn} \u2192 ${edge.toModel}.${edge.toColumn}`;
  return [
    ends,
    edge.cardinality.replace(/-/g, ' '),
    edge.role ? `role: ${edge.role}` : '',
    edge.discrepancyStatus ? DISCREPANCY_PHRASE[edge.discrepancyStatus] : '',
  ].filter(Boolean).join(' \u00b7 ');
}
