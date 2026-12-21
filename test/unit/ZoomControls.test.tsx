// @vitest-environment jsdom
/**
 * ZoomControls — zoom and Fit at the bottom left of the editor's canvas.
 * Fit pads the top by the toolbar's own bottom edge, so the top row of
 * tables never ends up under it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const flow = vi.hoisted(() => ({ zoomIn: vi.fn(), zoomOut: vi.fn(), fitView: vi.fn() }));
const chrome = vi.hoisted(() => ({ zoomControls: { left: 53, width: 124 } as { left: number; width: number } | null }));
vi.mock('@xyflow/react', () => ({
  Panel: ({ children, className, style }: { children: React.ReactNode; className?: string; style?: React.CSSProperties }) => <div className={className} style={style}>{children}</div>,
  useReactFlow: () => flow,
  useStore: (select: (s: unknown) => unknown) => select({ transform: [0, 0, 0.786] }),
}));
vi.mock('@erd-studio/renderer/editor', () => ({ useCanvasChrome: () => chrome }));

import { ZoomControls } from '../../webview/components/ZoomControls/ZoomControls';

const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  vi.clearAllMocks();
  chrome.zoomControls = { left: 53, width: 124 };
});

describe('ZoomControls', () => {
  it('zooms out and in, and shows the level', () => {
    const { container } = render(<ZoomControls />);
    expect(screen.getByText('79%')).toBeTruthy();
    press('Zoom out');
    press('Zoom in');
    expect(flow.zoomOut).toHaveBeenCalledTimes(1);
    expect(flow.zoomIn).toHaveBeenCalledTimes(1);
    expect((container.querySelector('.zoom-controls') as HTMLElement).style.marginLeft).toBe('53px');
  });

  it("Fit pads the top by the toolbar's bottom edge, not a flat 0.1", () => {
    const { container } = render(<div className="react-flow"><div className="toolbar-container" /><ZoomControls /></div>);
    (container.querySelector('.react-flow') as HTMLElement).getBoundingClientRect = () => ({ top: 0, bottom: 800, height: 800 }) as DOMRect;
    (container.querySelector('.toolbar-container') as HTMLElement).getBoundingClientRect = () => ({ top: 15, bottom: 87, height: 72 }) as DOMRect;
    press('Fit to screen');
    expect(flow.fitView.mock.calls).toEqual([[{ padding: { top: '99px', right: 0.1, bottom: 0.1, left: 0.1 }, maxZoom: 1, duration: 200 }]]);
  });

  it('gives way where a narrow canvas has no room', () => {
    chrome.zoomControls = null;
    const { container } = render(<ZoomControls />);
    expect(container.innerHTML).toBe('');
  });
});
