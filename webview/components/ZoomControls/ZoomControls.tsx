/**
 * ZoomControls — zoom out, the zoom level, zoom in and Fit, at the bottom
 * left of the canvas between the legend's ? button and the counts. The
 * editor only: a page that embeds the viewer has its own.
 *
 * Where it sits comes from the shared canvas chrome (`useCanvasChrome`), so
 * it moves beside the open legend with the counts, and gives way when an
 * open detail panel leaves a narrow editor no room for it.
 */

import { useCallback } from 'react';
import { Panel, useReactFlow, useStore } from '@xyflow/react';
import { useCanvasChrome } from '@erd-studio/renderer/editor';

import { FIT_MAX_ZOOM, fitViewPadding, measureTopInsetFrom } from '../../lib/fitViewPadding';
import { IconFit, IconMinus, IconPlus } from '../Toolbar/toolbarIcons';
import './ZoomControls.css';

export function ZoomControls() {
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  const percent = useStore((s) => Math.round(s.transform[2] * 100));
  const { zoomControls } = useCanvasChrome();

  // Top padding = the toolbar's own bottom edge, so Fit never leaves the top
  // row of cards under it (Logical and Physical alike).
  const fit = useCallback(() => {
    fitView({ padding: fitViewPadding(measureTopInsetFrom(null)), maxZoom: FIT_MAX_ZOOM, duration: 200 });
  }, [fitView]);

  if (!zoomControls) return null;

  return (
    <Panel
      position="bottom-left"
      className="zoom-controls"
      style={{ marginLeft: zoomControls.left, width: zoomControls.width }}
    >
      <button type="button" className="zoom-controls__button" onClick={() => zoomOut({ duration: 200 })} title="Zoom out" aria-label="Zoom out">
        <IconMinus size={14} />
      </button>
      <span className="zoom-controls__level">{percent}%</span>
      <button type="button" className="zoom-controls__button" onClick={() => zoomIn({ duration: 200 })} title="Zoom in" aria-label="Zoom in">
        <IconPlus size={14} />
      </button>
      <button type="button" className="zoom-controls__button" onClick={fit} title="Fit to screen" aria-label="Fit to screen">
        <IconFit size={14} />
      </button>
    </Panel>
  );
}
