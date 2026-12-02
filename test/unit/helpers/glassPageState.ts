/**
 * What the glass sidebar's page makes of each `state` the host sends
 * (html.ts's state handler): a section sent as `{ key, same: true }` is the
 * one the page already has, one with `sameNodes` keeps the rows the page
 * already has, and each row's `icon` and `inline` index the message's
 * `icons` and `inlines`. Tests that read the last state's sections read them
 * through this, as the page draws them.
 */
import type { GlassInlineAction, GlassSection, GlassSectionUnchanged, SerialisedIcon, SerialisedNode } from '../../../src/providers/glassSidebar/protocol';

function unpack(nodes: readonly SerialisedNode[], icons: readonly SerialisedIcon[], inlines: readonly GlassInlineAction[][]): SerialisedNode[] {
  return nodes.map((n) => {
    const raw = n as unknown as { icon?: unknown; inline?: unknown };
    return {
      ...n,
      ...(typeof raw.icon === 'number' ? { icon: icons[raw.icon] } : {}),
      ...(typeof raw.inline === 'number' ? { inline: inlines[raw.inline] } : {}),
      ...(n.children ? { children: unpack(n.children, icons, inlines) } : {}),
    };
  });
}

/** A `postMessage` that records each message as the page sees it, with every state's sections in full. */
export function asThePageSeesIt<M extends { type: string }>(record: (message: M) => void): (message: M) => void {
  let had: GlassSection[] = [];
  return (message) => {
    if (message.type !== 'state') {
      record(message);
      return;
    }
    const { sections: sent, icons = [], inlines = [], ...rest } = message as unknown as {
      sections: Array<GlassSection | GlassSectionUnchanged>; icons?: SerialisedIcon[]; inlines?: GlassInlineAction[][];
    };
    const sections = sent.map((s): GlassSection | undefined => {
      const before = had.find((h) => h.key === s.key);
      if ('same' in s) return before;
      if (s.sameNodes) {
        const { sameNodes: _same, ...head } = s;
        return { ...head, nodes: before?.nodes ?? [] };
      }
      return { ...s, nodes: unpack(s.nodes, icons, inlines) };
    }).filter((s): s is GlassSection => s !== undefined);
    had = sections;
    record({ ...rest, sections } as unknown as M);
  };
}
