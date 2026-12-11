import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * "There's work" signal from the web app to the worker.
 *
 * Both run in one container, so touching a file is enough. It lets the worker
 * stop querying Postgres while nobody is using the site: a query every two
 * seconds keeps a serverless database (Neon) awake around the clock and burns
 * a month of free compute in about sixteen days.
 *
 * Only a hint. The worker also checks hourly, so a missed signal delays a job
 * rather than losing it.
 */
const wakeFile = () => path.join(os.tmpdir(), "clipcore-wake");

export function signalWork(file = wakeFile()) {
  try {
    fs.writeFileSync(file, String(Date.now()));
  } catch {
    // Never fail a request over a hint.
  }
}

/** When work was last signalled, in ms; 0 if never. */
export function lastSignal(file = wakeFile()) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** Keep polling this long after the last sign of activity. */
export const ACTIVE_WINDOW_MS = 4 * 60 * 1000;
/** While idle, still check this often. */
export const IDLE_CHECK_MS = 60 * 60 * 1000;

/**
 * Should the worker query the database now?
 *
 * @param {{now:number, lastActivity:number, lastPoll:number, inFlight:number, nextJobAt:number|null}} state
 */
export function shouldPoll({ now, lastActivity, lastPoll, inFlight, nextJobAt }) {
  return (
    inFlight > 0 ||
    now - lastActivity < ACTIVE_WINDOW_MS ||
    (nextJobAt != null && now >= nextJobAt) ||
    now - lastPoll >= IDLE_CHECK_MS
  );
}
