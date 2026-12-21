/**
 * useCompare — the comparison between the two stages: whether it is on, and
 * starting and stopping it. Shared by the dbt menu, which starts it, and the
 * "Comparing with …" pill beside the stage tabs, which stops it. Only in a
 * dbt project: without one there is nothing to compare with.
 */

import { useCallback } from 'react';

import { useEditorStore } from '../../store/editorStore';
import { useSend } from '../../hooks/useMessageBus';
import type { Stage } from '../../../src/types/semantic';

/** The comparison's words on each stage: the design against dbt, or dbt against the design. */
export function compareWording(stage: Stage, against?: Stage | null): { start: string; title: string; comparing: string } {
  const other = (against ?? (stage === 'physical' ? 'logical' : 'physical')) === 'logical' ? 'your design' : 'dbt';
  return {
    ...(stage === 'physical'
      ? { start: 'Compare with design', title: 'Compare what dbt has with your design' }
      : { start: 'Compare with dbt', title: 'Compare this design with the dbt project' }),
    comparing: `Comparing with ${other}`,
  };
}

export function useCompare(stage: Stage) {
  const send = useSend();
  const comparing = useEditorStore((s) => s.discrepancyVisible);
  const against = useEditorStore((s) => s.discrepancyCompareStage);
  const setVisible = useEditorStore((s) => s.setDiscrepancyVisible);
  const setCompareStage = useEditorStore((s) => s.setDiscrepancyCompareStage);

  const start = useCallback(() => {
    const compareAgainst: Stage = stage === 'physical' ? 'logical' : 'physical';
    setCompareStage(compareAgainst);
    setVisible(true);
    send({ type: 'toggleDiscrepancy', payload: { enabled: true, compareAgainst } });
  }, [stage, send, setCompareStage, setVisible]);

  const stop = useCallback(() => {
    setVisible(false);
    setCompareStage(null);
    send({ type: 'toggleDiscrepancy', payload: { enabled: false } });
  }, [send, setCompareStage, setVisible]);

  return { comparing, start, stop, wording: compareWording(stage, against) };
}
