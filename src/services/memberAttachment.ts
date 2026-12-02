/**
 * The relationships a set of tables owns, worked out from the Refs that touch
 * them only: what opening one diagram needs, without reading every table
 * file in the library (§5.1, §7.6).
 *
 * `attachRelationships` over the whole library (`TableLibraryService.libraryAttachment`)
 * resolves the two ends of every Ref, so it reads every table a Ref names —
 * on a large library, nearly all of them. A diagram only needs what its own
 * tables own, and only the Refs that can land in one of their lists
 * ({@link refsMembersMayOwn}) are attached, with both ends resolved exactly
 * as the whole-library lookup resolves them. That gives each member the same
 * list, in the same order, as the whole-library attach: a hub table that
 * thousands of other tables point at reads only the tables its own Refs
 * point at, not the thousands.
 *
 * When an end cannot be resolved by its name to a table that reads (a
 * dangling end, a DBML alias, a broken file), the whole-library lookup may
 * fall back to aliases declared anywhere in the library, so this gives up
 * and returns null: the caller then attaches the whole library, as before.
 *
 * No `vscode`, no file access: the caller resolves names.
 */

import { attachRelationships } from '@erd-studio/core/dbml';
import type { DbmlAttachReading, DbmlAttachResult, DbmlAttachTable, DbmlRefEndHint, DbmlStoredRef } from '@erd-studio/core';

/** Thrown inside {@link memberAttachment} when an end needs the whole library. */
class NeedsWholeLibrary extends Error {}

/** A column as `linkKey` compares it. */
const columnKey = (column: string): string => `${column}`.trim().toLowerCase();

/** A directed column pair (`from` → `to`) as one key. */
const pairKey = (from: string, to: string): string => `${columnKey(from)}\u0000${columnKey(to)}`;

/**
 * The lower-case names a Ref end can be written with and still resolve to
 * one of the tables `memberKeys` (lower-case names): each name, and each
 * DBML alias the tables of that name declare (`aliasesOf`). The lookup
 * resolves an end only by a table's name or its alias (`dbmlTableLookup`),
 * never by a `use … as` alias, so an end spelled any other way is not a
 * member.
 */
export function memberSpellings(memberKeys: Iterable<string>, aliasesOf: (lowerName: string) => readonly string[]): Set<string> {
  const touching = new Set<string>();
  for (const key of memberKeys) {
    touching.add(key.toLowerCase());
    for (const alias of aliasesOf(key.toLowerCase())) touching.add(alias.toLowerCase());
  }
  return touching;
}

/**
 * The Refs (and pending lines) of `refs` that can land in the list of a
 * table spelled one of `touching` ({@link memberSpellings}) when the whole
 * library is attached, in file order. `attachRelationships` puts a Ref in
 * its owner's list, the owner being the table its foreign-key end resolves
 * to, and keeps one copy of each link (`linkKey`): so a member's list is
 * decided by
 *
 * 1. the Refs whose foreign-key end (`fromModel` as read) is spelled as a
 *    member: the Refs it may own;
 * 2. a one-to-one the reader left to the keys (`oneToOneDirection: 'keys'`)
 *    with either end spelled as a member: the attach may turn it round, so
 *    either end may own it;
 * 3. the copies of those links stored the other way round, owned by the
 *    other table (`other.b > member.a` beside `member.a > other.b`): which
 *    copy is kept decides whether the member's list has the link. Such a
 *    copy names the member at its primary-key end and joins the same two
 *    columns in reverse, so a Ref whose primary-key end is spelled as a
 *    member is kept when one of its column pairs is the reverse of a pair
 *    of a Ref kept by rule 1 or 2 (compared without case, the tables not
 *    compared: a superset).
 *
 * Every other Ref is owned by a table spelled as no member and is no copy
 * of a member's link (a copy of a link joins the same two tables, one of
 * them the member's), so it changes no member's list. Dropping it changes
 * nothing else a member's list depends on either: the order of the Refs
 * kept, the copy a tie keeps (`libraryCopyRank`'s last part is the order of
 * the Refs, kept as it was) and each composite's key (worked out from its
 * owner's own list).
 */
export function refsMembersMayOwn(refs: readonly DbmlStoredRef[], touching: ReadonlySet<string>): DbmlStoredRef[] {
  const kept = membersMayOwn(refs, touching);
  return refs.filter((ref) => kept.has(ref));
}

/** {@link refsMembersMayOwn} over every Ref of several files at once: a copy stored the other way round may be in another file. */
function membersMayOwn(refs: readonly DbmlStoredRef[], touching: ReadonlySet<string>): Set<DbmlStoredRef> {
  const named = (name: string): boolean => touching.has(name.toLowerCase());
  const mayOwn = (ref: DbmlStoredRef): boolean => {
    const first = ref.relationships[0];
    if (!first) return false;
    return named(first.fromModel) || (ref.oneToOneDirection === 'keys' && named(first.toModel));
  };
  const kept = new Set<DbmlStoredRef>();
  // Rule 3's pairs: the reverse of every pair a member may own (both ways round for a Ref the keys orient).
  const reversed = new Set<string>();
  for (const ref of refs) {
    if (!mayOwn(ref)) continue;
    kept.add(ref);
    for (const rel of ref.relationships) {
      reversed.add(pairKey(rel.toColumn, rel.fromColumn));
      if (ref.oneToOneDirection === 'keys') reversed.add(pairKey(rel.fromColumn, rel.toColumn));
    }
  }
  if (reversed.size === 0) return kept;
  for (const ref of refs) {
    if (kept.has(ref)) continue;
    const first = ref.relationships[0];
    if (!first || !named(first.toModel)) continue;
    if (ref.relationships.some((rel) => reversed.has(pairKey(rel.fromColumn, rel.toColumn)))) kept.add(ref);
  }
  return kept;
}

/**
 * `readings` with only the Refs and pending lines a member may own
 * ({@link refsMembersMayOwn}, over every file at once); each file's other
 * fields as read.
 */
export function readingsMembersMayOwn(readings: ReadonlyArray<DbmlAttachReading>, touching: ReadonlySet<string>): DbmlAttachReading[] {
  // Live Refs and pending lines are attached alike: the reverse copy of a pending line may be a live Ref, in any file.
  const kept = membersMayOwn(readings.flatMap((item) => (item.reading?.readable
    ? [...item.reading.refs, ...(item.reading.pending ?? [])]
    : [])), touching);
  return readings.map((item) => (item.reading ? {
    ...item,
    reading: {
      ...item.reading,
      refs: item.reading.refs.filter((ref) => kept.has(ref)),
      ...(item.reading.pending ? { pending: item.reading.pending.filter((ref) => kept.has(ref)) } : {}),
    },
  } : item));
}

/**
 * The attachment of the Refs in `readings` that a table of `memberKeys`
 * (lower-case names) may own ({@link refsMembersMayOwn}). `resolve(lowerName, hint)`
 * answers as the whole-library lookup would: the readable, unshadowed table
 * the end names (by name; where tables of one name are told apart by
 * identity, by what the end says beside it, `hint`), or undefined when there
 * is none, several and nothing decides, or its file does not read. Null when
 * the whole library is needed. `aliasesOf(lowerName)` lists the DBML aliases
 * the tables of a member's name declare (default: the alias of the table
 * `resolve` gives for the bare name).
 *
 * Only the members' lists in `byOwner` are complete (and `locations` and
 * `duplicates` for their links); the other reports (`orphaned`, `warnings`)
 * cover only the Refs attached here.
 */
export function memberAttachment(
  readings: ReadonlyArray<DbmlAttachReading>,
  memberKeys: ReadonlySet<string>,
  resolve: (lowerName: string, hint?: DbmlRefEndHint) => DbmlAttachTable | undefined,
  aliasesOf: (lowerName: string) => readonly string[] = (key) => {
    const alias = resolve(key)?.dbmlAlias;
    return alias ? [alias] : [];
  },
): DbmlAttachResult | null {
  const filtered = readingsMembersMayOwn(readings, memberSpellings(memberKeys, aliasesOf));
  const lookup = (name: string, hint?: DbmlRefEndHint): DbmlAttachTable => {
    const table = resolve(name.toLowerCase(), hint);
    if (!table) throw new NeedsWholeLibrary();
    return table;
  };
  try {
    return attachRelationships(filtered, lookup);
  } catch (err) {
    if (err instanceof NeedsWholeLibrary) return null;
    throw err;
  }
}
