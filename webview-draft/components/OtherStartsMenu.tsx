/**
 * **More ways to start ▾**: the draft's other starts that are not drawn as
 * buttons. Each item posts its id only (`otherStart`); the host maps it to a
 * fixed command.
 */

import type { DraftOtherStart, DraftOtherStartItem } from '../../src/types/draft';
import { OTHER_WAYS_TO_START } from '../lib/wording';
import { GUIDE_TARGETS } from '../../src/types/onboardingGuide';
import { BannerMenu } from './BannerMenu';

export interface OtherStartsMenuProps {
  items: readonly DraftOtherStartItem[];
  disabled: boolean;
  onStart(start: DraftOtherStart): void;
}

export function OtherStartsMenu({ items, disabled, onStart }: OtherStartsMenuProps) {
  return (
    <BannerMenu
      label={OTHER_WAYS_TO_START}
      items={items}
      disabled={disabled}
      guideTarget={GUIDE_TARGETS.draftMore}
      onPick={(id) => onStart(id as DraftOtherStart)}
    >
      {OTHER_WAYS_TO_START}
      <span className="draft-menu__caret" aria-hidden="true">▾</span>
    </BannerMenu>
  );
}
