/**
 * The chunker `src/services/dbmlFileCompile.ts` shipped until 2.0.12, kept
 * verbatim (apart from `chunkRefs` as a parameter) as the reference the
 * equivalence test compares the lazy chunker with. It builds every chunk
 * before returning, each from a character array of the whole file: time and
 * memory grow with chunks x file size. Never import it from `src/`.
 */

import type { FileFacts } from '../../../src/services/dbmlFileCompile';

const CHUNK_USES = 48;

function blankRange(chars: string[], start: number, end: number): void {
  for (let i = Math.max(0, start); i < Math.min(chars.length, end); i++) if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
}

function lineRanges(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  return starts;
}

function lastPart(name: string): string {
  const parts = name.toLowerCase().split('.');
  return parts[parts.length - 1];
}

const SPLITTABLE_USE = /^\s*use\s*\{\s*table\s+[^,{}]+(?:,\s*table\s+[^,{}]+)*\s*\}\s*from\s+(['"])[^'"\n]*\1\s*(?:\/\/.*)?$/;
const WHOLE_USE = /^\s*(?:re)?use\b[^\n]*\bfrom\s+(['"])[^'"\n]*\1\s*(?:\/\/.*)?$/;

export function referenceChunksOf(text: string, facts: FileFacts, chunkRefs = 24): Array<{ text: string; uses: FileFacts['uses'] }> | null {
  const starts = lineRanges(text);
  const lineText = (line: number): string => text.slice(starts[line - 1] ?? 0, starts[line] ?? text.length).replace(/\r?\n$/, '');
  if (!facts.uses.every((u) => WHOLE_USE.test(lineText(u.line)))) return null;
  const splittable = facts.uses.map((u) => !u.wildcard && SPLITTABLE_USE.test(lineText(u.line)));

  const parent = facts.uses.map((_, i) => i);
  const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const usesOfName = new Map<string, number[]>();
  facts.uses.forEach((u, i) => {
    if (!splittable[i]) return;
    for (const t of u.tables) usesOfName.set(t.toLowerCase(), [...(usesOfName.get(t.toLowerCase()) ?? []), i]);
  });
  for (const ids of usesOfName.values()) for (const id of ids.slice(1)) { const a = find(ids[0]); const b = find(id); if (a !== b) parent[a] = b; }
  const groupOf = (i: number): number => find(i);
  const groupMembers = new Map<number, number[]>();
  facts.uses.forEach((_, i) => { if (splittable[i]) groupMembers.set(groupOf(i), [...(groupMembers.get(groupOf(i)) ?? []), i]); });

  const chunks: Array<{ refs: Set<number>; groups: Set<number> }> = [];
  facts.refs.forEach((ref, i) => {
    if (i % chunkRefs === 0) chunks.push({ refs: new Set(), groups: new Set() });
    const chunk = chunks[chunks.length - 1];
    chunk.refs.add(i);
    for (const m of ref.relationships) {
      for (const name of [m.fromModel, m.toModel]) {
        for (const id of usesOfName.get(name.toLowerCase()) ?? usesOfName.get(lastPart(name)) ?? []) chunk.groups.add(groupOf(id));
      }
    }
  });
  const needed = new Set(chunks.flatMap((c) => [...c.groups]));
  let spare: { refs: Set<number>; groups: Set<number> } | undefined;
  let spareLines = 0;
  for (const [group, members] of groupMembers) {
    if (needed.has(group)) continue;
    if (!spare || spareLines + members.length > CHUNK_USES) {
      spare = { refs: new Set(), groups: new Set() };
      chunks.push(spare);
      spareLines = 0;
    }
    spare.groups.add(group);
    spareLines += members.length;
  }
  if (chunks.length <= 1) return null;

  return chunks.map((chunk) => {
    const chars = text.split('');
    facts.refs.forEach((ref, i) => { if (!chunk.refs.has(i)) blankRange(chars, ref.start, ref.fullEnd); });
    const kept = facts.uses.filter((_, i) => !splittable[i] || chunk.groups.has(groupOf(i)));
    facts.uses.forEach((u, i) => {
      if (!splittable[i] || chunk.groups.has(groupOf(i))) return;
      blankRange(chars, starts[u.line - 1] ?? 0, starts[u.line] ?? text.length);
    });
    return { text: chars.join('').replace(/^[ \t]+$/gm, ''), uses: kept };
  });
}
