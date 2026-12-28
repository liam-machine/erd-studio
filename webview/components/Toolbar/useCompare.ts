/**
 * useCompare — the comparison of the design with dbt: whether it is on, and
 * starting and stopping it. Shared by the dbt menu, which starts it, and the
 * "Comparing with dbt" pill beside the stage tabs and the Compare panel,
 * which stop it. Only in a dbt project: without one there is nothing to
 * compare with.
 *
 * It is always the design that is compared, because its changes are made
 * there. Asked for on the Physical tab, it opens the Logical tab first
 * (`comparePending`) and starts once the design is on screen
 * ({@link useStartPendingCompare}).
 */

import { useCallback, useEffect } from 'react';

import { useEditorStore } from '../../store/editorStore';
import { useSend } from '../../hooks/useMessageBus';
import { nextStageRequestId } from '../../lib/stageRequest';
import type { Stage } from '../../../src/types/semantic';

/** The comparison's words on each stage. */
export function compareWording(stage: Stage): { start: string; title: string; comparing: string } {
  return {
    ...(stage === 'physical'
      ? { start: 'Compare with design', title: 'Open your design and compare it with what dbt has' }
      : { start: 'Compare with dbt', title: 'Compare this design with the dbt project' }),
    comparing: 'Comparing with dbt',
  };
}

export function useCompare(stage: Stage) {
  const send = useSend();
  const comparing = useEditorStore((s) => s.discrepancyVisible);
  const setVisible = useEditorStore((s) => s.setDiscrepancyVisible);
  const setCompareStage = useEditorStore((s) => s.setDiscrepancyCompareStage);
  const setPending = useEditorStore((s) => s.setComparePending);

  const start = useCallback(() => {
    if (stage !== 'logical') {
      setPending(true);
      send({ type: 'switchStage', payload: { stage: 'logical', requestId: nextStageRequestId() } });
      return;
    }
    setPending(false);
    // The last comparison's failure is answered by this one (#487); any other error stays.
    const { errorKind, setError } = useEditorStore.getState();
    if (errorKind === 'compare') setError(null);
    setCompareStage('physical');
    setVisible(true);
    send({ type: 'toggleDiscrepancy', payload: { enabled: true, compareAgainst: 'physical' } });
  }, [stage, send, setCompareStage, setPending, setVisible]);

  const stop = useCallback(() => {
    setVisible(false);
    send({ type: 'toggleDiscrepancy', payload: { enabled: false } });
  }, [send, setVisible]);

  return { comparing, start, stop, wording: compareWording(stage) };
}

/** Start the comparison asked for on the Physical tab once the design is on screen. Used once, by the Compare panel. */
export function useStartPendingCompare(): void {
  const pending = useEditorStore((s) => s.comparePending);
  const stage = useEditorStore((s) => s.domain?.stage);
  const { start } = useCompare(stage ?? 'physical');
  useEffect(() => {
    if (pending && stage === 'logical') start();
  }, [pending, stage, start]);
}
