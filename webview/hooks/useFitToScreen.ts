/**
 * useFitToScreen — bring the whole diagram into view: the zoom controls'
 * Fit button and the canvas menu's Fit to Screen.
 */

import { useCallback } from 'react';
import { useReactFlow } from '@xyflow/react';

import { FIT_MAX_ZOOM, fitViewPadding, measureTopInsetFrom, comparePanelInset } from '../lib/fitViewPadding';

export function useFitToScreen(): () => void {
  const { fitView } = useReactFlow();
  // Top padding = the toolbar's own bottom edge, so Fit never leaves the top
  // row of cards under it (Logical and Physical alike).
  return useCallback(() => {
    void fitView({ padding: fitViewPadding(measureTopInsetFrom(null), comparePanelInset()), maxZoom: FIT_MAX_ZOOM, duration: 200 });
  }, [fitView]);
}
