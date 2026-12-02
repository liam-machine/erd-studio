/**
 * Phase A of the onboarding guide (Show Me Around) on the draft page: the
 * banner, More ways to start, and the control that keeps the draft — the
 * last step waits for that click, or for the callout's own button of the
 * same name, in Next's place. Steps and text come from the
 * pure `draftGuideSteps` (the user's own source, tables and relationships);
 * the guide itself posts only `{ type: 'guide', action: 'step' | 'skip' }`
 * (its button runs the banner's own handler). Hidden
 * while the host works (Saving…, Drawing…), back if a Keep did not save.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';

import type { DraftToHost, DraftView } from '../../src/types/draft';
import {
  GUIDE_LABELS,
  draftGuideProgress,
  draftGuideSteps,
  guideTargetSelector,
  type GuideStep,
} from '../../src/types/onboardingGuide';
import { CoachMark } from '../../webview/components/Guide/CoachMark';
import { pickAnchor, type GuideRect } from '../../webview/components/Guide/coachMarkPlacement';

export interface DraftGuideProps {
  view: DraftView;
  nothingFound?: boolean;
  semanticDir?: string;
  /** Carried on after Open your folder: More ways to start is left out. */
  resumed?: boolean;
  /** The host is working on an answer: the guide steps aside until it is back. */
  hidden: boolean;
  post(message: DraftToHost): void;
  /** The last step's button: what the banner's control does. */
  onPress(action: NonNullable<GuideStep['press']>['action']): void;
  /** Skip guide (or Esc): the page stops showing it. */
  onEnd(): void;
}

function anchorRect(step: GuideStep): GuideRect | null {
  if (step.anchor.kind !== 'target') return null;
  const rects = step.anchor.targets.map((target) => {
    const el = document.querySelector(guideTargetSelector(target));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  });
  return pickAnchor(rects, { width: window.innerWidth, height: window.innerHeight });
}

/** The banner, its buttons and switcher included: a callout never covers what the step asks you to press. */
function bannerRects(): GuideRect[] {
  const banner = document.querySelector('.draft-banner');
  if (!banner) return [];
  const r = banner.getBoundingClientRect();
  return r.width > 0 || r.height > 0 ? [{ left: r.left, top: r.top, width: r.width, height: r.height }] : [];
}

export function DraftGuide({ view, nothingFound, semanticDir, resumed, hidden, post, onPress, onEnd }: DraftGuideProps) {
  const steps = useMemo(
    () => draftGuideSteps({ view, ...(nothingFound ? { nothingFound } : {}), ...(semanticDir !== undefined ? { semanticDir } : {}), ...(resumed ? { resumed } : {}) }),
    [view, nothingFound, semanticDir, resumed],
  );
  const [index, setIndex] = useState(0);
  const at = Math.min(index, steps.length - 1);
  const step = steps[at];

  useEffect(() => {
    if (step) post({ type: 'guide', action: 'step', step: step.id });
  }, [step?.id, post]); // eslint-disable-line react-hooks/exhaustive-deps

  const skip = useCallback(() => {
    post({ type: 'guide', action: 'skip' });
    onEnd();
  }, [post, onEnd]);

  if (!step || hidden) return null;
  const { press } = step;
  return (
    <CoachMark
      stepKey={step.id}
      title={step.title}
      text={step.text}
      progress={draftGuideProgress(at, steps.length)}
      resolveAnchor={() => anchorRect(step)}
      avoid={bannerRects}
      {...(at > 0 ? { onBack: () => setIndex(at - 1) } : {})}
      next={press
        ? { label: press.label, onClick: () => onPress(press.action), deliberate: true }
        : { label: GUIDE_LABELS.next, onClick: () => setIndex(at + 1) }}
      backLabel={GUIDE_LABELS.back}
      skipLabel={GUIDE_LABELS.skip}
      onSkip={skip}
      onEscape={skip}
    />
  );
}
