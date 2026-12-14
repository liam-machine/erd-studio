/**
 * #420: a finished day's final heartbeat is kept until the Worker answers
 * 2xx, and tried again later while the Worker still accepts its day.
 *
 * Until #420 the final went out once, at the next activation or hourly
 * check, and was lost if that one request failed (about one finished day in
 * six in an install's first week). The Worker upserts on `(install_id, day)`,
 * last write wins, so sending the same day's body again changes nothing, and
 * a final that arrives later still replaces the day's interim copy.
 *
 * Pure and vscode-free: `TelemetryService` keeps the list in `globalState`
 * (`erdStudio.telemetry.pendingFinals`, never sent) and owns the timers.
 * The body is stored exactly as it was first handed to the logger (already
 * built from the allowlists and trimmed), and is resent unchanged.
 */

import { daysBetween, HEARTBEAT_VERSION, MAX_HEARTBEAT_AGE_DAYS, type HeartbeatBody } from './telemetryPayload';

/** One finished day's final, waiting for the Worker's 2xx. */
export interface PendingFinal {
  body: HeartbeatBody;
  /** How many times it has been handed to the logger. */
  tries: number;
  /** Epoch ms of the last hand-off. */
  lastTry?: number;
  /**
   * Epoch ms of a hand-off that has seen neither a response nor a failure
   * yet. Still set at the next start means the host ended mid-send, or the
   * logger never called the sender (`heartbeatFinalUnconfirmed`).
   */
  handedAt?: number;
}

/** At most one final per day the Worker accepts (it takes days up to 7 old). */
export const MAX_PENDING_FINALS = MAX_HEARTBEAT_AGE_DAYS + 1;
/** A final is handed to the logger at most this many times, then given up. */
export const MAX_FINAL_TRIES = 12;
/**
 * A final is not tried again sooner than this after its first hand-off; the
 * wait doubles with each try, up to {@link FINAL_RETRY_MAX_GAP_MS}, so a
 * window left open offline spreads its tries over about 40 hours.
 */
export const FINAL_RETRY_GAP_MS = 10 * 60_000;
export const FINAL_RETRY_MAX_GAP_MS = 6 * 60 * 60_000;
/**
 * A hand-off older than this with no outcome is unconfirmed: well past the
 * 5 s send limit, so another window's send still in flight is not counted.
 */
export const FINAL_UNCONFIRMED_AFTER_MS = 60_000;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function isEpoch(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0;
}

/**
 * The stored list, read defensively: only entries whose body is a heartbeat of
 * this contract version, for `installId`, with a real day. Anything else
 * (a hand-edited state, a body from a future contract) is left out.
 */
export function readPendingFinals(stored: unknown, installId: string | undefined): PendingFinal[] {
  if (!Array.isArray(stored)) return [];
  const out: PendingFinal[] = [];
  for (const entry of stored) {
    if (!entry || typeof entry !== 'object') continue;
    const { body, tries, lastTry, handedAt } = entry as Partial<PendingFinal>;
    if (!body || typeof body !== 'object' || body.v !== HEARTBEAT_VERSION) continue;
    if (typeof body.day !== 'string' || !DAY.test(body.day)) continue;
    if (typeof body.installId !== 'string' || (installId !== undefined && body.installId !== installId)) continue;
    if (!body.features || typeof body.features !== 'object' || !body.errors || typeof body.errors !== 'object') continue;
    if (out.some((e) => e.body.day === body.day)) continue;
    out.push({
      body,
      tries: typeof tries === 'number' && Number.isInteger(tries) && tries >= 0 ? tries : 0,
      ...(isEpoch(lastTry) ? { lastTry } : {}),
      ...(isEpoch(handedAt) ? { handedAt } : {}),
    });
  }
  return out;
}

/**
 * `list` with `body` waiting to be sent: a body for a day already listed
 * replaces it (one final per day, never a duplicate), and past
 * {@link MAX_PENDING_FINALS} the oldest days go.
 */
export function queueFinal(list: readonly PendingFinal[], body: HeartbeatBody): PendingFinal[] {
  const next = [...list.filter((e) => e.body.day !== body.day), { body, tries: 0 }];
  next.sort((a, b) => a.body.day.localeCompare(b.body.day));
  return next.slice(Math.max(0, next.length - MAX_PENDING_FINALS));
}

/**
 * Finals the Worker would no longer take (older than
 * {@link MAX_HEARTBEAT_AGE_DAYS} on `today`) or that have had all their
 * tries, split from the rest. A day that is not yet over by this clock (a
 * clock set back) is kept: {@link finalDue} holds it until it is.
 */
export function pruneFinals(list: readonly PendingFinal[], today: string): { keep: PendingFinal[]; dropped: number } {
  const keep: PendingFinal[] = [];
  let dropped = 0;
  for (const e of list) {
    const age = daysBetween(e.body.day, today);
    const live = Number.isFinite(age) && age <= MAX_HEARTBEAT_AGE_DAYS && e.tries < MAX_FINAL_TRIES;
    if (live) keep.push(e);
    else dropped++;
  }
  return { keep, dropped };
}

/** How long after try number `tries` (1 = the first) the next may go: 10 min, doubling, at most 6 h. */
export function finalRetryGap(tries: number): number {
  return Math.min(FINAL_RETRY_GAP_MS * 2 ** Math.max(0, Math.min(tries, 16) - 1), FINAL_RETRY_MAX_GAP_MS);
}

/**
 * Whether `e` may be handed to the logger at `now`, on `today`: its day is
 * over, and it was never tried, or its last hand-off ended (or went
 * unconfirmed) at least {@link finalRetryGap} ago.
 */
export function finalDue(e: PendingFinal, now: number, today: string): boolean {
  if (!(daysBetween(e.body.day, today) >= 1)) return false;
  if (e.tries === 0 || e.lastTry === undefined) return true;
  if (e.handedAt !== undefined && now - e.handedAt < FINAL_UNCONFIRMED_AFTER_MS) return false;
  return now - e.lastTry >= finalRetryGap(e.tries);
}

/** How one POST ended, as the client sees it. Never the response body. */
export type PostOutcome =
  | { kind: 'ok' }
  /** The Worker answered with a status that is not 2xx. `retry` when trying later could help. */
  | { kind: 'refused'; retry: boolean }
  /** `fetch` threw: offline, DNS, TLS, a proxy, or the send time limit. */
  | { kind: 'failed' }
  /** No endpoint to send to. */
  | { kind: 'skipped' };

/**
 * The outcome for a response status. A 5xx (a D1 outage, the kill switch),
 * 408 or 429 may pass later; any other 4xx is a body the Worker will refuse
 * again, so it is given up rather than sent until it expires.
 */
export function outcomeOfStatus(status: number): PostOutcome {
  if (status >= 200 && status < 300) return { kind: 'ok' };
  return { kind: 'refused', retry: status >= 500 || status === 408 || status === 429 };
}
