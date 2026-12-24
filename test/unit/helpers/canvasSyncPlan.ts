/**
 * The sync plan the canvas builds for `selections`: what Compare's buttons act
 * on (`applyCompareChanges`, `requestDbtChanges`) and what is written for
 * Claude Code, whichever side each selection takes. Null when the canvas
 * answers with an error instead.
 */
import type * as vscode from 'vscode';
import type { SemanticEditorProvider } from '../../../src/providers/SemanticEditorProvider';
import type { GroundTruth, SyncPlan } from '../../../src/types/syncPlan';

interface Host {
  openPanels: Map<string, { panel?: unknown; document?: unknown }>;
  compareSyncPlan(panelKey: string, document: unknown, webview: vscode.Webview, selections: Record<string, GroundTruth>): Promise<SyncPlan | null>;
}

export async function canvasSyncPlan(
  provider: SemanticEditorProvider,
  panel: unknown,
  selections: Record<string, GroundTruth>,
): Promise<SyncPlan | null> {
  const host = provider as unknown as Host;
  const key = [...host.openPanels].find(([, open]) => open.panel === panel)?.[0];
  if (key === undefined) throw new Error('the panel is not open');
  const document = host.openPanels.get(key)!.document;
  const plan = await host.compareSyncPlan(key, document, (panel as { webview: vscode.Webview }).webview, selections);
  // As it is written to .sync-plan.json.
  return plan ? JSON.parse(JSON.stringify(plan)) as SyncPlan : null;
}
