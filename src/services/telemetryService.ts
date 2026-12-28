/**
 * Usage telemetry: one anonymous heartbeat per UTC day.
 *
 * Counters for "today" accumulate in globalState through the reducers in
 * `telemetryPayload.ts`. When the day rolls over — checked on activation and
 * hourly — the finished day's final is sent and the counters start again. The
 * send goes through `vscode.env.createTelemetryLogger`, so it honours
 * `telemetry.telemetryLevel` and shows in Output → Telemetry; on top of that,
 * nothing is recorded or sent while `vscode.env.isTelemetryEnabled` is false or
 * `erdStudio.telemetry.enabled` is off. No failure is ever shown or logged:
 * no toast, no log line. A finished day's final is kept until the Worker
 * answers 2xx and tried again later while the Worker still takes its day
 * (#420, `finalHeartbeats.ts`); an interim copy is sent once.
 *
 * During an install's first week, and on any day a new error code is counted,
 * an interim copy of today's summary may also go out the same day (at most
 * {@link MAX_PROVISIONAL_SENDS}, marked `heartbeatProvisional`, through the
 * same logger); the final one the next day replaces it in the Worker.
 *
 * Call sites use the {@link telemetry} facade, one short line each. It is a
 * no-op until {@link TelemetryService} is constructed, so code that runs
 * without one (tests, the no-project fallback) needs no guard.
 */

import { createHash, randomInt, randomUUID } from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';

import { getErdStudioSetting } from './configService';
import { safeBaseUrl } from './feedbackAnalysisService';
import {
  buildHeartbeat,
  emptyCounters,
  FIRST_DRAFT_FEATURES,
  heartbeatHash,
  isMajorUpdate,
  provisionalBody,
  provisionalDue,
  provisionalTrigger,
  trimHeartbeat,
  ttfFeature,
  type HeartbeatEnv,
  type ProvisionalReason,
  hostBucket,
  rememberDay,
  remoteBucket,
  stampEnv,
  recordAssistants,
  recordHarnesses,
  recordPhysicalTooling,
  heartbeatDue,
  nextDay,
  recordActivation,
  recordCanvasLoad,
  recordCanvasOpen,
  recordCanvasPaint,
  recordDiagramUse,
  recordRepo,
  recordLibraryTables,
  daysBetween,
  MAX_DIAGRAM_ID,
  recordCatalog,
  recordError,
  recordFeature,
  recordFeatureOnce,
  recordManifest,
  recordStage,
  recordTrail,
  retractTrail,
  trailKept,
  onboardingWindowDay,
  nextTrailWindow,
  TRAIL_AWAY_MIN_MS,
  trailError,
  utcDay,
  hostHeldFeature,
  hostWaitFeature,
  type HostWait,
  type ActivationOutcome,
  type CounterEnv,
  type DailyCounters,
  type HeartbeatBody,
  type ManifestState,
  type SubjectAreaLoadStep,
  type TelemetryErrorCode,
  type TelemetryFeature,
  type TelemetrySchemaFormat,
  type TelemetryStage,
  type TelemetryAssistant,
  type TelemetryHarness,
  type TelemetryPhysicalTool,
  type TelemetryPlatform,
  type TrailEvent,
  type TrailMarker,
  TRAIL_DAYS,
  MAX_PROVISIONAL_SENDS,
} from './telemetryPayload';
import { canvasLoadFeature, canvasPaintFeature } from './telemetryCanvas';
import {
  FINAL_RETRY_GAP_MS,
  FINAL_UNCONFIRMED_AFTER_MS,
  finalDue,
  finalRetryGap,
  outcomeOfStatus,
  pruneFinals,
  queueFinal,
  readPendingFinals,
  type PendingFinal,
  type PostOutcome,
} from './finalHeartbeats';
import { repoHashOf } from './repoHash';
import { invariantErrorCodes, surveyFeatures } from './relationshipHealth';
import type { RelationshipInvariant, RelationshipSurvey } from './relationshipHealth';

/** Where heartbeats go. Served by the Worker in `telemetry/`. */
export const TELEMETRY_ENDPOINT = 'https://erd-studio-telemetry.w2solutions.ai/v1/heartbeat';

export const TELEMETRY_ENABLED_SETTING = 'telemetry.enabled';

const COUNTERS_KEY = 'erdStudio.telemetry.counters';
const INSTALL_KEY = 'erdStudio.telemetry.install';
const FIRST_SEEN_KEY = 'erdStudio.telemetry.firstSeenDay';
/** Recent UTC days with an activation / a canvas open. Dates stay on the device; only counts are sent. */
const ACTIVE_DAYS_KEY = 'erdStudio.telemetry.activeDays';
const CANVAS_DAYS_KEY = 'erdStudio.telemetry.canvasDays';
const FIRST_CANVAS_KEY = 'erdStudio.telemetry.firstCanvasDay';
/**
 * The number made up for each diagram this install has opened:
 * `{ [fingerprint]: [id, last day used] }`. The fingerprint (a SHA-256 of the
 * file's URI) and the day stay on the device; only the random `id` is sent.
 */
const DIAGRAM_IDS_KEY = 'erdStudio.telemetry.diagramIds';
/** A diagram not used for this long is forgotten (the Worker keeps 90 days, so its number means nothing after that). */
const DIAGRAM_ID_KEEP_DAYS = 90;
const MAX_DIAGRAM_IDS = 500;
/** B2: today's interim copies — `{ day, sent, hash }`. Never sent. */
const PROVISIONAL_KEY = 'erdStudio.telemetry.provisional';
/**
 * B5: an update happened (`{ major }`), written before the update reload can
 * return from `activate()` and read on the next start. No version text.
 */
export const PENDING_UPDATE_KEY = 'erdStudio.telemetry.pendingUpdate';
/** B5: this install's first counted start was an update, so it is not a new user's first week. Never sent. */
const UPGRADED_INSTALL_KEY = 'erdStudio.telemetry.upgradedInstall';
/**
 * B5: the UTC day of the first start after a major update (1.x to 2.x). The
 * trail and the onboarding interim copies are kept for {@link TRAIL_DAYS}
 * days from it. Only the day is kept, never a version. Never sent.
 */
const MAJOR_SEEN_KEY = 'erdStudio.telemetry.majorSeenDay';
/** B15: epoch ms of the first run, and whether the first draft / diagram has been timed. Never sent. */
const FIRST_RUN_AT_KEY = 'erdStudio.telemetry.firstRunAt';
const FIRST_DRAFT_DONE_KEY = 'erdStudio.telemetry.firstDraftDone';
const FIRST_DIAGRAM_DONE_KEY = 'erdStudio.telemetry.firstDiagramDone';
/**
 * #420: finished days' finals not yet acknowledged by the Worker
 * (`PendingFinal[]`, at most one per day). Never sent as such: each body is
 * resent exactly as it was first handed to the logger.
 */
export const PENDING_FINALS_KEY = 'erdStudio.telemetry.pendingFinals';

const HEARTBEAT_EVENT = 'heartbeat';
const ROLLOVER_INTERVAL_MS = 60 * 60 * 1000;
const SEND_TIMEOUT_MS = 5_000;
/** B2: an interim copy waits this long after the event that asked for it (debounced). */
export const PROVISIONAL_DEBOUNCE_MS = 30_000;
/** B2: on a first-week day, an interim copy is considered this long after start. */
export const PROVISIONAL_SETTLE_MS = 2 * 60_000;
/** Bodies waiting for the logger's sender; more than this and the oldest is dropped. */
const MAX_OUTGOING = 12;

/** A body waiting for the logger's sender; `final` when it is a finished day's final (#420): its day and body hash. */
interface Outgoing {
  body: HeartbeatBody;
  final?: { day: string; hash: string };
}

interface StoredProvisional {
  day: string;
  sent: number;
  hash: string;
}

interface StoredInstall {
  id: string;
  /** UTC day the id was minted. Informational: the id is never replaced. */
  createdDay: string;
}

let endpointOverride: string | null = null;

/**
 * Overrides {@link TELEMETRY_ENDPOINT}. **Tests only** — nothing in the
 * extension calls this. Pass `null` to go back to the constant.
 */
export function setTelemetryEndpointForTests(endpoint: string | null): void {
  endpointOverride = endpoint;
}

/** The heartbeat URL, or `''` when it is not somewhere a request may be sent. */
function telemetryEndpoint(): string {
  return safeBaseUrl(endpointOverride ?? TELEMETRY_ENDPOINT);
}

export class TelemetryService implements vscode.Disposable {
  private readonly logger: vscode.TelemetryLogger;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly timer: ReturnType<typeof setInterval>;
  /**
   * The body the sender posts. VS Code's logger clones and scrubs the data it
   * is handed and prefixes the event name, so the sender posts the body
   * {@link buildHeartbeat} produced rather than whatever arrives through it.
   */
  private outgoing: Outgoing[] = [];
  /** The running environment, stamped onto the day's counters on every update. */
  private readonly env: CounterEnv;
  /** This window's number in today's onboarding trail, once it has added to it. */
  private trailWindow: { day: string; n: number } | undefined;
  /** When each away marker was added (`window`, or a canvas by key), for a quick return to take it back. */
  private readonly awaySince = new Map<string, number>();
  /** The repository hash of each folder a diagram was opened in, so git's config is read once per window. */
  private readonly repoHashes = new Map<string, string | undefined>();
  /** The UTC day this window activated, for the trail's `dayContinued` (B15). */
  private readonly activationDay = utcDay(new Date());
  /** B2: the pending debounced interim copy, and why (an error outranks onboarding). */
  private provisionalTimer: ReturnType<typeof setTimeout> | undefined;
  private provisionalReason: ProvisionalReason | undefined;
  private settleTimer: ReturnType<typeof setTimeout> | undefined;
  /** #420: the next look at the finals still waiting for the Worker's 2xx. */
  private finalRetryTimer: ReturnType<typeof setTimeout> | undefined;
  /** #420: a POST that settles after dispose sets no timer. */
  private disposed = false;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.env = {
      extVersion: String(context.extension?.packageJSON?.version ?? ''),
      vscodeVersion: vscode.version,
      host: hostBucket(vscode.env.appName ?? ''),
      remote: remoteBucket(vscode.env.remoteName, vscode.env.uiKind === vscode.UIKind.Web),
      // B5: Liam's own installs set ERD_STUDIO_INTERNAL=1, read once here; there is no setting for it.
      dev: (context.extensionMode !== undefined && context.extensionMode !== vscode.ExtensionMode.Production)
        || process.env.ERD_STUDIO_INTERNAL === '1',
    };
    this.logger = vscode.env.createTelemetryLogger(
      {
        sendEventData: (eventName) => {
          if (!eventName.endsWith(HEARTBEAT_EVENT)) return;
          const item = this.outgoing.shift();
          if (!item) return;
          const posted = postHeartbeat(item.body);
          const final = item.final;
          if (final !== undefined) void posted.then((outcome) => this.finalSettled(final, outcome));
        },
        // Never send stack traces or error details.
        sendErrorData: () => {},
      },
      { ignoreBuiltInCommonProperties: true },
    );
    this.disposables.push(
      this.logger,
      // Turning telemetry off discards what was counted, so nothing gathered
      // before the switch is sent if it is switched back on later.
      vscode.env.onDidChangeTelemetryEnabled((enabled) => {
        if (!enabled) this.discard();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(`erdStudio.${TELEMETRY_ENABLED_SETTING}`) && !this.enabled()) this.discard();
      }),
      // #420: a telemetry level below usage sends nothing, so no final waits to be sent later either.
      this.logger.onDidChangeEnableStates((logger) => {
        if (!logger.isUsageEnabled) this.forgetFinals();
      }),
    );
    // The trail's window markers: away while another app or VS Code window has the focus.
    if (typeof vscode.window.onDidChangeWindowState === 'function') {
      this.disposables.push(vscode.window.onDidChangeWindowState((e) => this.away('window', !e.focused, 'windowAway', 'windowBack')));
    }
    this.timer = setInterval(() => {
      this.rollover();
      this.flushFinals();
    }, ROLLOVER_INTERVAL_MS);
    this.timer.unref?.();
    active = this;
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.timer);
    this.cancelProvisional();
    this.cancelFinalRetry();
    for (const d of this.disposables) d.dispose();
    if (active === this) active = undefined;
  }

  /** Both VS Code's switch and ours must allow it. Ours can only turn it off. */
  enabled(): boolean {
    return vscode.env.isTelemetryEnabled && getErdStudioSetting<boolean>(TELEMETRY_ENABLED_SETTING, true) !== false;
  }

  /**
   * Send the finished day, if the day has changed since the counters were
   * started. Called on activation, hourly and before every update. #420: the
   * final is stored before the counters move on, and stays stored until the
   * Worker answers 2xx ({@link flushFinals}).
   */
  rollover(): void {
    const today = utcDay(new Date());
    const state = this.context.globalState.get<DailyCounters>(COUNTERS_KEY);
    if (state?.day === today) return;
    const queued = state !== undefined && this.enabled() && heartbeatDue(state, today) && this.queueFinal(state, today);
    void this.context.globalState.update(COUNTERS_KEY, state ? nextDay(state, today) : emptyCounters(today));
    if (queued) this.flushFinals();
  }

  /**
   * Whether every one of `features` is flagged in today's counters already,
   * so recording any of them once a day would change nothing. Reads only.
   */
  recordedToday(features: readonly TelemetryFeature[]): boolean {
    const state = this.context.globalState.get<DailyCounters>(COUNTERS_KEY);
    return state?.day === utcDay(new Date()) && features.every((f) => (state.features?.[f] ?? 0) > 0);
  }

  update(reducer: (state: DailyCounters) => DailyCounters): void {
    if (!this.enabled()) return;
    this.rollover();
    const state = this.context.globalState.get<DailyCounters>(COUNTERS_KEY) ?? emptyCounters(utcDay(new Date()));
    // Stamped before the reducer counts anything, so stampEnv sees what an
    // earlier version had counted today (versionMixed, B5).
    const next = reducer(stampEnv(state, this.env));
    // Nothing changed (a trail marker on a day without a trail): no write.
    if (next === state) return;
    void this.context.globalState.update(COUNTERS_KEY, next);
    const trigger = provisionalTrigger(state, next);
    if (trigger) this.scheduleProvisional(trigger, PROVISIONAL_DEBOUNCE_MS);
  }

  /**
   * Run `reducer`, then add `event` to the onboarding trail when it is kept
   * today ({@link trailKept}); with `onlyIfChanged`, only when the reducer
   * changed something (a once-a-day flag already set is not a new event).
   */
  record(reducer: (state: DailyCounters) => DailyCounters, event?: TrailEvent, onlyIfChanged = false): void {
    this.update((s) => {
      const next = reducer(s);
      if (event === undefined || (onlyIfChanged && next === s)) return next;
      return this.withTrail(next, event, Date.now());
    });
  }

  /** `state` with `event` on its trail at `now`, if the trail is kept today. */
  withTrail(state: DailyCounters, event: TrailEvent, now: number): DailyCounters {
    if (!trailKept(state, this.firstSeenDay(state.day), event, this.majorSeenDay())) return state;
    if (this.trailWindow?.day !== state.day) this.trailWindow = { day: state.day, n: nextTrailWindow(state) };
    // B15: today's trail begins in a window that was activated on an earlier UTC day.
    const begun = Array.isArray(state.trail) && state.trail.length > 0;
    const first = !begun && this.activationDay < state.day ? recordTrail(state, 'dayContinued', now, this.trailWindow.n) : state;
    return recordTrail(first, event, now, this.trailWindow.n);
  }

  /**
   * An away / back change for `key` (the window, or one canvas): the away
   * marker now, and on return either the back marker or, within
   * {@link TRAIL_AWAY_MIN_MS} and with nothing recorded since, neither.
   */
  away(key: string, isAway: boolean, awayEvent: TrailMarker, backEvent: TrailMarker): void {
    const now = Date.now();
    if (isAway) {
      if (this.awaySince.has(key)) return;
      this.awaySince.set(key, now);
      this.record((s) => s, awayEvent);
      return;
    }
    const since = this.awaySince.get(key);
    if (since === undefined) return;
    this.awaySince.delete(key);
    if (now - since < TRAIL_AWAY_MIN_MS) {
      const n = this.trailWindow?.n;
      if (n !== undefined) this.update((s) => retractTrail(s, awayEvent, n));
      return;
    }
    this.record((s) => s, backEvent);
  }

  /** A canvas closed: no back marker will follow its away one. */
  forgetAway(key: string): void {
    this.awaySince.delete(key);
  }

  /** Remember that today had an activation (`active`) or a canvas open (`canvas`). */
  markDay(kind: 'active' | 'canvas'): void {
    if (!this.enabled()) return;
    const today = utcDay(new Date());
    const key = kind === 'active' ? ACTIVE_DAYS_KEY : CANVAS_DAYS_KEY;
    void this.context.globalState.update(key, rememberDay(this.context.globalState.get<string[]>(key), today));
    if (kind === 'canvas' && !this.context.globalState.get<string>(FIRST_CANVAS_KEY)) {
      void this.context.globalState.update(FIRST_CANVAS_KEY, today);
    }
  }

  /**
   * The number that stands for the diagram at `uri`: looked up, or made up at
   * random the first time it is seen. `undefined` while telemetry is off, so
   * nothing is kept then.
   */
  diagramId(uri: string): number | undefined {
    if (!this.enabled()) return undefined;
    const today = utcDay(new Date());
    const fingerprint = createHash('sha256').update(uri).digest('hex').slice(0, 24);
    const stored = this.context.globalState.get<Record<string, [number, string]>>(DIAGRAM_IDS_KEY);
    const ids = planDiagramIds(stored, fingerprint, today, () => randomInt(1, MAX_DIAGRAM_ID + 1));
    if (ids.changed) void this.context.globalState.update(DIAGRAM_IDS_KEY, ids.map);
    return ids.id;
  }

  /**
   * The hash of the repository holding the diagram at `uri` (`repoHash.ts`).
   * `undefined` while telemetry is off, so git's config is not read then.
   */
  repoHash(uri: string): string | undefined {
    if (!this.enabled()) return undefined;
    try {
      const parsed = vscode.Uri.parse(uri);
      if (parsed.scheme !== 'file') return undefined;
      const folder = path.dirname(parsed.fsPath);
      if (!this.repoHashes.has(folder)) this.repoHashes.set(folder, repoHashOf(parsed.fsPath));
      return this.repoHashes.get(folder);
    } catch {
      return undefined;
    }
  }

  /**
   * #420: store the finished day's final, built and trimmed (B3) as it will
   * be sent, among the finals waiting for the Worker's 2xx. Only while it
   * could be sent (an endpoint, and the logger at usage level), so nothing
   * waits to be posted on its own later. Returns whether it was stored.
   */
  private queueFinal(state: DailyCounters, today: string): boolean {
    try {
      if (!telemetryEndpoint() || !this.logger.isUsageEnabled) return false;
      const body = trimHeartbeat(buildHeartbeat(state, this.heartbeatEnv(state, today)));
      void this.context.globalState.update(PENDING_FINALS_KEY, queueFinal(this.pendingFinals(), body));
      return true;
    } catch {
      return false;
    }
  }

  /** #420: the stored finals waiting for the Worker's 2xx, read defensively. */
  private pendingFinals(): PendingFinal[] {
    const install = this.context.globalState.get<StoredInstall>(INSTALL_KEY);
    return readPendingFinals(this.context.globalState.get<unknown>(PENDING_FINALS_KEY), install?.id);
  }

  private storeFinals(list: readonly PendingFinal[]): void {
    void this.context.globalState.update(PENDING_FINALS_KEY, list.length > 0 ? list : undefined);
  }

  /**
   * #420: hand every waiting final that is due to the logger: a new one at
   * once, an earlier one {@link finalRetryGap} after its last try. One
   * the Worker would no longer take, or that has had all its tries, is given
   * up (`heartbeatFinalDropped`); one handed off long ago with no outcome
   * (the host ended mid-send, or the logger never called the sender) is
   * counted as `heartbeatFinalUnconfirmed` and tried again. Called after a
   * rollover, on activation, hourly and by the retry timer. Never throws.
   */
  flushFinals(): void {
    try {
      if (this.context.globalState.get<unknown>(PENDING_FINALS_KEY) === undefined) return;
      // Switched off (perhaps while ERD Studio was not running, so no event reached discard()): forgotten, never sent later.
      if (!this.enabled() || !this.logger.isUsageEnabled) {
        this.forgetFinals();
        return;
      }
      if (!telemetryEndpoint()) return;
      const now = Date.now();
      const today = utcDay(new Date(now));
      const { keep, dropped } = pruneFinals(this.pendingFinals(), today);
      let unconfirmed = 0;
      const due: PendingFinal[] = [];
      const next = keep.map((e) => {
        let entry = e;
        if (entry.handedAt !== undefined && now - entry.handedAt >= FINAL_UNCONFIRMED_AFTER_MS) {
          unconfirmed++;
          const { handedAt: _stale, ...rest } = entry;
          entry = rest;
        }
        if (!finalDue(entry, now, today)) return entry;
        const handed = { ...entry, tries: entry.tries + 1, lastTry: now, handedAt: now };
        due.push(handed);
        return handed;
      });
      this.storeFinals(next);
      this.countQuiet('heartbeatFinalDropped', dropped);
      this.countQuiet('heartbeatFinalUnconfirmed', unconfirmed);
      for (const e of due) this.post(e.body, { day: e.body.day, hash: heartbeatHash(e.body) });
      // The rest wait for their gap (or for their day to end, on a clock set back): look again when the first is due.
      const waits = next.filter((e) => !due.includes(e)).map((e) => (e.lastTry ?? now) + finalRetryGap(e.tries) - now);
      if (waits.length > 0) this.scheduleFinalRetry(Math.min(...waits));
    } catch {
      // Telemetry never breaks the caller.
    }
  }

  /**
   * #420: what one final's POST came to. A 2xx, or a refusal that trying
   * again cannot change (a 4xx other than 408 / 429), takes it off the list;
   * anything else leaves it for a later try. Counted into today's counters,
   * so the counts travel with the next heartbeat that gets through:
   * `heartbeatPostThrew` (the request threw), `heartbeatPostRefused` (the
   * Worker answered, not 2xx), `heartbeatFinalRetried` (a 2xx on a later
   * try). Never throws.
   */
  private finalSettled(final: { day: string; hash: string }, outcome: PostOutcome): void {
    try {
      if (outcome.kind === 'skipped') return;
      const list = this.pendingFinals();
      // The same body only: a newer final for the day (a second window's) stays until its own answer.
      const at = list.findIndex((e) => e.body.day === final.day && heartbeatHash(e.body) === final.hash);
      const entry = at >= 0 ? list[at] : undefined;
      const done = outcome.kind === 'ok' || (outcome.kind === 'refused' && !outcome.retry);
      if (entry) {
        const { handedAt: _settled, ...rest } = entry;
        this.storeFinals(done ? list.filter((_, i) => i !== at) : list.map((e, i) => (i === at ? rest : e)));
      }
      if (outcome.kind === 'failed') this.countQuiet('heartbeatPostThrew', 1);
      if (outcome.kind === 'refused') this.countQuiet('heartbeatPostRefused', 1);
      if (outcome.kind === 'refused' && !outcome.retry && entry) this.countQuiet('heartbeatFinalDropped', 1);
      if (outcome.kind === 'ok' && entry && entry.tries > 1) this.countQuiet('heartbeatFinalRetried', 1);
      if (!done && entry) this.scheduleFinalRetry(finalRetryGap(entry.tries));
    } catch {
      // Telemetry never breaks the caller.
    }
  }

  /** `n` counts of `feature` in today's counters, off the onboarding trail. */
  private countQuiet(feature: TelemetryFeature, n: number): void {
    for (let i = 0; i < n; i++) this.update((s) => recordFeature(s, feature));
  }

  /**
   * #420: one look at the waiting finals `delay` ms from now (at least
   * {@link FINAL_RETRY_GAP_MS}), unless one is already set. Unref'd: it never
   * keeps the host alive.
   */
  private scheduleFinalRetry(delay: number): void {
    if (this.finalRetryTimer || this.disposed) return;
    this.finalRetryTimer = setTimeout(() => {
      this.finalRetryTimer = undefined;
      this.flushFinals();
    }, Math.max(FINAL_RETRY_GAP_MS, Number.isFinite(delay) ? delay : FINAL_RETRY_GAP_MS));
    this.finalRetryTimer.unref?.();
  }

  private cancelFinalRetry(): void {
    if (this.finalRetryTimer) clearTimeout(this.finalRetryTimer);
    this.finalRetryTimer = undefined;
  }

  /** #420: nothing waits to be sent once telemetry is off or below usage level. */
  private forgetFinals(): void {
    this.cancelFinalRetry();
    if (this.context.globalState.get<unknown>(PENDING_FINALS_KEY) !== undefined) {
      void this.context.globalState.update(PENDING_FINALS_KEY, undefined);
    }
  }

  /**
   * Hand `body` to the logger, trimmed under the size guard (B3). The sender
   * takes bodies in the order they were queued, so an interim copy never
   * replaces a final one that is waiting. A body is queued only while the
   * logger would pass it on (telemetry level at usage), so nothing waits to be
   * posted on its own later. `final` marks a finished day's final, whose
   * outcome is kept (#420).
   */
  private post(body: HeartbeatBody, final?: { day: string; hash: string }): void {
    if (!this.logger.isUsageEnabled) return;
    const sent = trimHeartbeat(body);
    this.outgoing.push(final === undefined ? { body: sent } : { body: sent, final });
    if (this.outgoing.length > MAX_OUTGOING) this.outgoing.shift();
    this.logger.logUsage(HEARTBEAT_EVENT, { ...sent });
  }

  private heartbeatEnv(state: DailyCounters, today: string): HeartbeatEnv {
    return {
      installId: this.installId(today),
      extVersion: this.env.extVersion,
      vscodeVersion: this.env.vscodeVersion,
      platform: process.platform,
      firstSeenDay: this.firstSeenDay(state.day),
      activeDays: this.context.globalState.get<string[]>(ACTIVE_DAYS_KEY),
      canvasDays: this.context.globalState.get<string[]>(CANVAS_DAYS_KEY),
      firstCanvasDay: this.context.globalState.get<string>(FIRST_CANVAS_KEY) ?? null,
      host: this.env.host,
      remote: this.env.remote,
      dev: this.env.dev,
    };
  }

  /**
   * B2: ask for an interim copy `delay` ms from now. A later ask replaces the
   * earlier (debounced); an error outranks onboarding. The timer is unref'd.
   */
  private scheduleProvisional(reason: ProvisionalReason, delay: number): void {
    if (this.provisionalTimer) clearTimeout(this.provisionalTimer);
    this.provisionalReason = this.provisionalReason === 'error' ? 'error' : reason;
    this.provisionalTimer = setTimeout(() => {
      const why = this.provisionalReason ?? reason;
      this.provisionalTimer = undefined;
      this.provisionalReason = undefined;
      this.sendProvisional(why);
    }, delay);
    this.provisionalTimer.unref?.();
  }

  private cancelProvisional(): void {
    if (this.provisionalTimer) clearTimeout(this.provisionalTimer);
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.provisionalTimer = undefined;
    this.provisionalReason = undefined;
    this.settleTimer = undefined;
  }

  /**
   * B2: send an interim copy of today's counters now, if {@link provisionalDue}
   * allows it. Same body as the final, plus `heartbeatProvisional` (in the
   * body only, never the stored counters), through the same logger. Never throws.
   */
  sendProvisional(reason: ProvisionalReason): void {
    try {
      if (!this.enabled() || !telemetryEndpoint() || !this.logger.isUsageEnabled) return;
      // No rollover here: a finished day is the hourly timer's to send. A
      // stale day is simply not today's (provisionalDue).
      const today = utcDay(new Date());
      const state = this.context.globalState.get<DailyCounters>(COUNTERS_KEY);
      if (!state) return;
      const body = buildHeartbeat(state, this.heartbeatEnv(state, today));
      const hash = heartbeatHash(body);
      const stored = this.context.globalState.get<StoredProvisional>(PROVISIONAL_KEY);
      const sameDay = stored?.day === today;
      const sentToday = sameDay && typeof stored?.sent === 'number' ? stored.sent : 0;
      const due = provisionalDue(state, today, {
        trailDay: this.onboardingDay(state.day),
        sentToday,
        lastHash: sameDay ? stored?.hash : undefined,
        hash,
        reason,
      });
      if (!due) return;
      void this.context.globalState.update(PROVISIONAL_KEY, { day: today, sent: Math.min(sentToday + 1, MAX_PROVISIONAL_SENDS), hash } satisfies StoredProvisional);
      this.post(provisionalBody(body));
    } catch {
      // Telemetry never breaks the caller.
    }
  }

  /** B2/B5: whether `day` may send onboarding interim copies ({@link onboardingWindowDay}). */
  private onboardingDay(day: string): boolean {
    return onboardingWindowDay(day, {
      firstSeenDay: this.firstSeenDay(day),
      upgradedInstall: this.context.globalState.get<boolean>(UPGRADED_INSTALL_KEY) === true,
      majorSeenDay: this.majorSeenDay(),
    });
  }

  /** B5: the day of the first start after the latest major update, if any. */
  private majorSeenDay(): string | undefined {
    const stored = this.context.globalState.get<string>(MAJOR_SEEN_KEY);
    return typeof stored === 'string' ? stored : undefined;
  }

  /**
   * A random id, never `vscode.env.machineId`, minted once per VS Code profile
   * and kept for good (it used to be replaced every 30 days). Switching
   * telemetry off does not clear it; nothing is sent while it is off.
   */
  private installId(today: string): string {
    const stored = this.context.globalState.get<StoredInstall>(INSTALL_KEY);
    if (stored?.id) return stored.id;
    const fresh: StoredInstall = { id: randomUUID(), createdDay: today };
    void this.context.globalState.update(INSTALL_KEY, fresh);
    return fresh.id;
  }

  private firstSeenDay(fallback: string): string {
    const stored = this.context.globalState.get<string>(FIRST_SEEN_KEY);
    if (stored) return stored;
    void this.context.globalState.update(FIRST_SEEN_KEY, fallback);
    return fallback;
  }

  /** Called on activation, before anything is counted. */
  start(): void {
    const pending = this.context.globalState.get<{ major?: boolean }>(PENDING_UPDATE_KEY);
    if (!this.context.globalState.get<string>(FIRST_SEEN_KEY)) {
      void this.context.globalState.update(FIRST_SEEN_KEY, utcDay(new Date()));
      // B5: first counted on an update (a user from before telemetry, or one
      // who had it off): an existing user, never an onboarding week.
      if (pending) void this.context.globalState.update(UPGRADED_INSTALL_KEY, true);
    }
    this.rollover();
    // #420: finals an earlier session could not get through (sent once a new final is queued above).
    this.flushFinals();
    // B5: telemetry turned off while ERD Studio was not running (no event
    // reached discard()) still forgets an open major-update window, so turning
    // it back on later never reopens the trail.
    if (!this.enabled() && this.context.globalState.get<string>(MAJOR_SEEN_KEY) !== undefined) {
      void this.context.globalState.update(MAJOR_SEEN_KEY, undefined);
    }
    if (pending) {
      void this.context.globalState.update(PENDING_UPDATE_KEY, undefined);
      // B5: a major update opens another TRAIL_DAYS window for the trail and
      // the onboarding interim copies (a minor or patch update never does).
      if (pending.major === true && this.enabled()) void this.context.globalState.update(MAJOR_SEEN_KEY, utcDay(new Date()));
      // Counted, not put on the trail: it would come before this window's windowOpened.
      this.update((s) => (pending.major === true ? recordFeatureOnce(recordFeatureOnce(s, 'extUpdated'), 'extUpdatedMajor') : recordFeatureOnce(s, 'extUpdated')));
    }
    // B2 trigger (c): a first-week day gets one look a couple of minutes in.
    if (this.settleTimer) clearTimeout(this.settleTimer);
    if (this.enabled() && this.onboardingDay(utcDay(new Date()))) {
      this.settleTimer = setTimeout(() => {
        this.settleTimer = undefined;
        this.sendProvisional('settle');
      }, PROVISIONAL_SETTLE_MS);
      this.settleTimer.unref?.();
    }
  }

  /** B15: the first run, timed from now. Kept on the device; only buckets are sent. */
  noteFirstRun(): void {
    if (!this.enabled() || this.context.globalState.get<number>(FIRST_RUN_AT_KEY) !== undefined) return;
    void this.context.globalState.update(FIRST_RUN_AT_KEY, Date.now());
  }

  /**
   * B15: the first real draft or first diagram with tables since the first
   * run, bucketed once per install. Installs with no recorded first run (from
   * before 2.0) are never timed.
   */
  firstOf(kind: 'draft' | 'diagram'): void {
    if (!this.enabled()) return;
    const doneKey = kind === 'draft' ? FIRST_DRAFT_DONE_KEY : FIRST_DIAGRAM_DONE_KEY;
    const firstRunAt = this.context.globalState.get<number>(FIRST_RUN_AT_KEY);
    if (typeof firstRunAt !== 'number' || this.context.globalState.get<boolean>(doneKey)) return;
    void this.context.globalState.update(doneKey, true);
    const feature = ttfFeature(kind, firstRunAt, Date.now());
    this.record((s) => recordFeatureOnce(s, feature), feature, true);
  }

  private discard(): void {
    this.cancelProvisional();
    this.forgetFinals();
    void this.context.globalState.update(COUNTERS_KEY, emptyCounters(utcDay(new Date())));
    void this.context.globalState.update(ACTIVE_DAYS_KEY, undefined);
    void this.context.globalState.update(CANVAS_DAYS_KEY, undefined);
    void this.context.globalState.update(FIRST_CANVAS_KEY, undefined);
    void this.context.globalState.update(DIAGRAM_IDS_KEY, undefined);
    void this.context.globalState.update(PROVISIONAL_KEY, undefined);
    void this.context.globalState.update(PENDING_UPDATE_KEY, undefined);
    void this.context.globalState.update(MAJOR_SEEN_KEY, undefined);
    void this.context.globalState.update(FIRST_RUN_AT_KEY, undefined);
    void this.context.globalState.update(FIRST_DRAFT_DONE_KEY, undefined);
    void this.context.globalState.update(FIRST_DIAGRAM_DONE_KEY, undefined);
  }
}

/**
 * The stored diagram numbers after one use of `fingerprint` on `today`: its
 * number (a new random one, different from every number kept, when it is
 * new), entries unused for {@link DIAGRAM_ID_KEEP_DAYS} days dropped, and the
 * least recently used dropped past {@link MAX_DIAGRAM_IDS}. `changed` is false
 * when the diagram was already used today, so a busy canvas writes once a day.
 */
export function planDiagramIds(
  stored: unknown,
  fingerprint: string,
  today: string,
  random: () => number,
): { id: number; map: Record<string, [number, string]>; changed: boolean } {
  const map: Record<string, [number, string]> = {};
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
      if (!Array.isArray(value) || value.length !== 2) continue;
      const [id, day] = value as [unknown, unknown];
      if (typeof id !== 'number' || !Number.isInteger(id) || id < 1 || id > MAX_DIAGRAM_ID) continue;
      if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
      map[key] = [id, day];
    }
  }
  const known = map[fingerprint];
  if (known && known[1] === today) return { id: known[0], map, changed: false };
  for (const [key, [, day]] of Object.entries(map)) {
    if (key !== fingerprint && daysBetween(day, today) >= DIAGRAM_ID_KEEP_DAYS) delete map[key];
  }
  let id = known?.[0];
  if (id === undefined) {
    const used = new Set(Object.values(map).map(([n]) => n));
    do id = random(); while (used.has(id));
  }
  map[fingerprint] = [id, today];
  const keys = Object.keys(map);
  if (keys.length > MAX_DIAGRAM_IDS) {
    const oldest = keys.filter(k => k !== fingerprint).sort((a, b) => map[a][1].localeCompare(map[b][1]));
    for (const key of oldest.slice(0, keys.length - MAX_DIAGRAM_IDS)) delete map[key];
  }
  return { id, map, changed: true };
}

/**
 * POST the body and say how it ended: a status only, never the response's
 * body. Never rejects, never logs: offline, a timeout, a 4xx or a 5xx are
 * outcomes, which only a final acts on (#420).
 */
async function postHeartbeat(body: HeartbeatBody): Promise<PostOutcome> {
  const url = telemetryEndpoint();
  if (!url) return { kind: 'skipped' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    try {
      await res.body?.cancel();
    } catch {
      // Nothing in it is read.
    }
    return outcomeOfStatus(res.status);
  } catch {
    // Never complains: a final is tried again later, an interim copy is not.
    return { kind: 'failed' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * B5: called in `activate()` before the update reload can return early, with
 * the version last activated and the one running now. Remembers that an
 * update happened (and whether the major version changed), never the
 * versions, for the next {@link TelemetryService.start} to count. Nothing is
 * kept while telemetry is off. Never throws.
 */
export async function notePendingUpdate(context: vscode.ExtensionContext, previous: string | undefined, current: string): Promise<void> {
  try {
    if (!previous || previous === current) return;
    if (!vscode.env.isTelemetryEnabled || getErdStudioSetting<boolean>(TELEMETRY_ENABLED_SETTING, true) === false) return;
    await context.globalState.update(PENDING_UPDATE_KEY, { major: isMajorUpdate(previous, current) });
  } catch {
    // Telemetry never blocks activation.
  }
}

/**
 * Whether this machine recorded a start after a major update
 * (`erdStudio.telemetry.majorSeenDay` holds a day). Read by the major update
 * notice's one catch-up look (`src/services/majorUpdateNotice.ts`) and by
 * nothing else; only whether it is set is used, never the day, and nothing is
 * sent. It is honest but not complete: the day is written only while
 * telemetry is on and is cleared when telemetry is switched off, so `false`
 * means "not recorded", never "no major update". Never throws.
 */
export function majorUpdateRecorded(context: vscode.ExtensionContext): boolean {
  try {
    return typeof context.globalState.get<unknown>(MAJOR_SEEN_KEY) === 'string';
  } catch {
    return false;
  }
}

let active: TelemetryService | undefined;

let errorCodeListener: ((code: TelemetryErrorCode) => void) | undefined;

/**
 * Called with every error code the facade records, **whether or not telemetry
 * is on** — the known-fixes check (`knownFixesService.ts`) sends nothing about
 * the user, so it has its own switch. One listener; `undefined` removes it.
 */
export function setErrorCodeListener(listener: ((code: TelemetryErrorCode) => void) | undefined): void {
  errorCodeListener = listener;
}

function errorRecorded(code: TelemetryErrorCode): void {
  try {
    errorCodeListener?.(code);
  } catch {
    // A listener must never break the call site that recorded the error.
  }
}

/**
 * One-line call sites. Each takes only fixed keys, booleans and counts, so a
 * name, path or message cannot be passed — except `diagramUsed`, whose URI is
 * swapped on the device for a random number and its repository's hash. Safe before a service exists.
 */
export const telemetry = {
  activation(outcome: ActivationOutcome, hasSemanticDir: boolean, domainCount: number): void {
    active?.record(s => recordActivation(s, { outcome, hasSemanticDir, domainCount }), 'windowOpened');
    active?.markDay('active');
  },
  canvasOpened(stage: TelemetryStage, format: TelemetrySchemaFormat, modelCount: number): void {
    active?.record(s => recordCanvasOpen(s, { stage, format, modelCount }), 'canvasOpened');
    active?.markDay('canvas');
    if (modelCount > 0) active?.firstOf('diagram');
  },
  /**
   * One open (`open`) or one edit request (`edit`) on the diagram at `uri`.
   * The URI goes no further than {@link TelemetryService.diagramId}, which
   * swaps it for a random number kept on the device; only that number and the
   * two counts are recorded. An open also notes the diagram's repository, as
   * the hash {@link TelemetryService.repoHash} makes on the device.
   */
  diagramUsed(uri: string, kind: 'open' | 'edit'): void {
    const id = active?.diagramId(uri);
    if (id !== undefined) active?.update(s => recordDiagramUse(s, id, kind));
    const repo = kind === 'open' ? active?.repoHash(uri) : undefined;
    if (repo !== undefined) active?.update(s => recordRepo(s, repo));
  },
  /** AI assistants detected on this machine (`detectAssistants()` ids). */
  assistants(found: readonly TelemetryAssistant[]): void {
    active?.update(s => recordAssistants(s, found));
  },
  /** ERD Studio harness targets installed, version-marked, in the open project. */
  harnesses(found: readonly TelemetryHarness[]): void {
    active?.update(s => recordHarnesses(s, found));
  },
  /** How the open workspace builds its physical tables (`detectPhysicalTooling()` flags). */
  physicalTooling(found: { tools: readonly TelemetryPhysicalTool[]; platforms: readonly TelemetryPlatform[] }): void {
    active?.update(s => recordPhysicalTooling(s, found));
  },
  /**
   * #331: the Table Library holds `count` tables, when a window with an ERD
   * folder opens. Recorded as one range key (the day's largest), never the
   * count, and off the onboarding trail.
   */
  libraryTables(count: number): void {
    active?.update(s => recordLibraryTables(s, count));
  },
  /**
   * #333: a canvas open took `ms` from `ready` to its diagram posted; `cold`
   * when it read at least one table file from disk. Recorded as one range
   * key (the day's slowest) and the cold flag, never the time. Off the
   * onboarding trail, except the day's first `canvasLoadOver20s`, which kept
   * its trail event from 2.0.0 (it was a `featureOnce`). #371: `slowStep`,
   * the step that held the open, adds its `canvasLoadSlow*` key when the
   * open took over 5 s (recordCanvasLoad's rule), also off the trail.
   */
  canvasLoad(ms: number, cold: boolean, slowStep?: SubjectAreaLoadStep): void {
    const key = canvasLoadFeature(ms);
    const service = active;
    if (!key || !service) return;
    service.update((s) => {
      const next = recordCanvasLoad(s, key, cold, slowStep);
      return key === 'canvasLoadOver20s' && !s.features.canvasLoadOver20s ? service.withTrail(next, key, Date.now()) : next;
    });
  },
  /** #333: a canvas's first paint came `ms` after its first diagram arrived. One range key (the day's slowest), off the trail. */
  canvasPaint(ms: number): void {
    const key = canvasPaintFeature(ms);
    if (key) active?.update((s) => recordCanvasPaint(s, key));
  },
  /**
   * One gap the host-lag monitor saw (`hostLag.ts`'s `onBlock`): counted under
   * one fixed range key (`hostWaitFeature`), and, for ERD Studio's own over 5 s,
   * under which kind of work held it (`hostHeldFeature`), never the time; an idle gap over
   * 2 min (sleep) and one under 1 s count nothing. Off the onboarding trail.
   * Gaps before the service exists are not counted.
   */
  hostWait(wait: HostWait): void {
    const key = hostWaitFeature(wait);
    if (key) active?.update((s) => recordFeature(s, key));
    const held = hostHeldFeature(wait);
    if (held) active?.update((s) => recordFeature(s, held));
  },
  /** Whether anything would be recorded now, so a caller can skip work whose only use is telemetry. */
  enabled(): boolean {
    return active?.enabled() === true;
  },
  /**
   * Whether every one of `features` is flagged today already (a once-a-day
   * flag of each would record nothing), so a caller can skip working them
   * out. False while telemetry is off or not started.
   */
  recordedToday(features: readonly TelemetryFeature[]): boolean {
    return active?.enabled() === true && active.recordedToday(features);
  },
  stage(stage: TelemetryStage): void {
    active?.update(s => recordStage(s, stage));
  },
  manifest(state: Exclude<ManifestState, 'unknown'>): void {
    active?.update(s => recordManifest(s, state));
  },
  catalog(present: boolean): void {
    active?.update(s => recordCatalog(s, present));
  },
  feature(feature: TelemetryFeature): void {
    active?.record(s => recordFeature(s, feature), feature);
    if (FIRST_DRAFT_FEATURES.includes(feature)) active?.firstOf('draft');
  },
  /** Count `feature` at most once per day (a presence flag). */
  featureOnce(feature: TelemetryFeature): void {
    active?.record(s => recordFeatureOnce(s, feature), feature, true);
    if (feature === 'firstRun') active?.noteFirstRun();
  },
  /**
   * Count `feature` without adding it to the onboarding trail (`once`: at most
   * once per day): for flags that describe what was shown or found rather
   * than something the user did, so they never use up the first day's trail.
   */
  featureQuiet(feature: TelemetryFeature, once = false): void {
    active?.update(s => (once ? recordFeatureOnce(s, feature) : recordFeature(s, feature)));
  },
  error(code: TelemetryErrorCode): void {
    errorRecorded(code);
    active?.record(s => recordError(s, code), trailError(code));
  },
  /** Canvas open: each relationship state found (`surveyLibrary`), at most once a day — counts only, never which links. */
  relationshipState(survey: RelationshipSurvey): void {
    const found = surveyFeatures(survey);
    const service = active;
    if (found.length > 0 && service) {
      service.update(s => found.reduce((acc, f) => {
        const next = recordFeatureOnce(acc, f);
        return next === acc ? acc : service.withTrail(next, f, Date.now());
      }, s));
    }
  },
  /** A relationship write or Move that succeeded: each new behaviour it used (`relationshipWriteUsage`, `moveUsage`). */
  relationshipUsage(used: readonly TelemetryFeature[]): void {
    const service = active;
    if (used.length > 0 && service) service.update(s => used.reduce((acc, f) => service.withTrail(recordFeature(acc, f), f, Date.now()), s));
  },
  /** After a relationship write: one error per invariant it broke (`checkRelationshipWrite`). */
  relationshipInvariants(broken: readonly RelationshipInvariant[]): void {
    const codes = invariantErrorCodes(broken);
    codes.forEach(errorRecorded);
    const service = active;
    if (codes.length > 0 && service) service.update(s => codes.reduce((acc, c) => service.withTrail(recordError(acc, c), trailError(c), Date.now()), s));
  },
  /**
   * A trail-only event ({@link TrailMarker}): it counts nothing, and is kept
   * only on a day the onboarding trail is.
   */
  marker(marker: TrailMarker): void {
    active?.record(s => s, marker);
  },
  /** A canvas went behind another tab (`visible` false) or came back. */
  canvasVisible(key: string, visible: boolean): void {
    active?.away(`canvas:${key}`, !visible, 'canvasHidden', 'canvasShown');
  },
  /** A canvas closed. */
  canvasClosed(key: string): void {
    active?.forgetAway(`canvas:${key}`);
    active?.record(s => s, 'canvasClosed');
  },
};
