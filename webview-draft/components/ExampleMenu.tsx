/**
 * The example banner's **…** menu: everything about the example itself, so
 * the banner's buttons are only the ways to the user's own model. Keep This
 * Example (saying where it saves), Try Another Example… (the switcher's
 * choices, unfolded in place), the starts with no button, and Discard.
 */

import type { DraftOtherStart, DraftOtherStartItem, DraftScopes } from '../../src/types/draft';
import { DISCARD, EXAMPLE_MENU, TRY_ANOTHER_EXAMPLE } from '../lib/wording';
import { GUIDE_TARGETS } from '../../src/types/onboardingGuide';
import { BannerMenu, type BannerMenuItem } from './BannerMenu';

export interface ExampleMenuProps {
  /** Keep's label, when it is not the banner's primary button. */
  keep?: { label: string; detail?: string };
  scopes?: DraftScopes;
  starts: readonly DraftOtherStartItem[];
  disabled: boolean;
  onKeep(): void;
  onScope(scopeId: string): void;
  onStart(start: DraftOtherStart): void;
  onDiscard(): void;
}

export function ExampleMenu({ keep, scopes, starts, disabled, onKeep, onScope, onStart, onDiscard }: ExampleMenuProps) {
  const items: BannerMenuItem[] = [
    ...(keep ? [{ id: 'keep', ...keep }] : []),
    ...(scopes && scopes.options.length > 1
      ? [{
        id: 'another',
        label: TRY_ANOTHER_EXAMPLE,
        opens: scopes.options.map((o) => ({
          id: `scope:${o.id}`,
          label: o.description ? `${o.label} · ${o.description}` : o.label,
          checked: o.id === scopes.current,
        })),
      }]
      : []),
    ...starts.map((s) => ({ id: `start:${s.id}`, label: s.label })),
  ];
  return (
    <BannerMenu
      symbol
      label={EXAMPLE_MENU}
      items={[...items, { id: 'discard', label: DISCARD, divided: items.length > 0 }]}
      disabled={disabled}
      guideTarget={GUIDE_TARGETS.draftMore}
      onPick={(id) => {
        if (id === 'keep') onKeep();
        else if (id === 'discard') onDiscard();
        else if (id.startsWith('scope:')) onScope(id.slice('scope:'.length));
        else onStart(id.slice('start:'.length) as DraftOtherStart);
      }}
    >
      <span aria-hidden="true">…</span>
    </BannerMenu>
  );
}
