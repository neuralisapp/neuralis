/**
 * The lines `neuralis upgrade --apply` prints that a caller reads back — each
 * worded or matched HERE once: `upgrade.mts` prints them, `update/stack.mts`
 * and the desktop app's supervisor read them. A leaf on purpose (no
 * `import.meta`, no `@neuralis/*`, no `spell()`): the desktop's main bundle
 * imports it without the host CLI's graph, and it ships with `scripts/cli`.
 *
 * The apply logs every line with a two-space indent; a module's dry-run
 * summary and the blocker list sit deeper, so a reader that keeps the indent
 * matches only the top-level lines.
 */

/** The opening of the checkpoint line, up to the restore command `upgrade.mts` `checkpointTakenLine` adds. */
export function checkpointTakenOpening(id: string): string {
  return `Checkpoint ${id} taken (`;
}

/** The checkpoint id an `upgrade --apply` run printed; null when it took none (nothing pending, or a resumed run). */
export function checkpointFromUpgradeOutput(output: string): string | null {
  return /Checkpoint (\S+) taken \(/.exec(output)?.[1] ?? null;
}

/** The offline check's reason when something answers on the app's own port (`checkpoint.mts`), up to the health URL it asked. */
export const APP_ANSWERS_ON = 'the app answers on ';

/** The origin a refusal for that reason names (`http://127.0.0.1:3100`); null when the text holds no such refusal. */
export function appAnswersOn(text: string): string | null {
  const at = text.indexOf(APP_ANSWERS_ON);
  if (at < 0) return null;
  const url = /^\S+/.exec(text.slice(at + APP_ANSWERS_ON.length))?.[0] ?? '';
  try {
    const { origin } = new URL(url);
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

/** The line an apply prints when no data format was raised. */
export const NOTHING_TO_UPGRADE = 'Nothing to upgrade: every offline data format is current.';

export function upgradeRaisedNothing(output: string): boolean {
  return output.includes(NOTHING_TO_UPGRADE);
}

/** The marker an apply prints beside each module it resumes — an earlier run wrote, so its checkpoint is the way back. */
export const RESUMING_MARKER = ' (resuming)';

export function upgradeResumed(output: string): boolean {
  return output.includes(RESUMING_MARKER);
}

/** The line an apply prints once a module's writes are done. */
export function moduleAppliedLine(id: string): string {
  return `${id}: applied.`;
}

/** The heading of the blocker list an apply prints before it refuses. */
export const BLOCKING_HEADING = 'Blocking (module: project · kind · file · field · reference · reason):';

/** The refusal's opening words (`<n> blocking item(s): …`), the error a blocked apply ends with. */
export function blockingRefusal(count: number): string {
  return `${count} blocking item(s)`;
}

/** How many items blocked the apply, read from its error text; null when it was not blocked. */
export function upgradeBlockedCount(errorText: string): number | null {
  const match = /(\d+) blocking item\(s\)/.exec(errorText);
  return match ? Number(match[1]) : null;
}

/**
 * An apply as its lines tell it, one top-level line at a time: `checking`
 * while the module list comes (`<id>: <kind> → v<n>[, …][ (resuming)]`),
 * `applying` from the checkpoint line or the first `<id>: applied.` on —
 * `total` is fixed then. `step` is 1-based: the module listed last while
 * checking, the module being applied while applying.
 */
export type UpgradeProgress = {
  phase: 'checking' | 'applying';
  modules: string[];
  /** The listed modules an earlier run already began (no checkpoint this run). */
  resumed: string[];
  step: number;
  total: number | null;
  applied: number;
  checkpoint: string | null;
  blocked: boolean;
};

export const UPGRADE_NOT_STARTED: UpgradeProgress = { phase: 'checking', modules: [], resumed: [], step: 0, total: null, applied: 0, checkpoint: null, blocked: false };

const MODULE_LINE = new RegExp(`^(\\S+): \\S+ → v\\d+(?:, \\S+ → v\\d+)*(${RESUMING_MARKER.replace(/[()]/g, '\\$&')})?$`);

/**
 * The progress after one stdout line (its indent kept); the SAME object when
 * the line changes nothing, so a caller re-renders only on a real step.
 */
export function readUpgradeLine(progress: UpgradeProgress, rawLine: string): UpgradeProgress {
  const top = /^ {0,2}(\S.*?)\s*$/.exec(rawLine);
  if (!top) return progress;
  const line = top[1]!;
  if (line === BLOCKING_HEADING) return progress.blocked ? progress : { ...progress, blocked: true };
  const taken = /^Checkpoint (\S+) taken \(/.exec(line);
  if (taken) return { ...progress, phase: 'applying', checkpoint: taken[1]!, total: progress.modules.length, step: Math.min(1, progress.modules.length) };
  const applied = /^(\S+): applied\.$/.exec(line);
  if (applied && progress.modules.includes(applied[1]!)) {
    const total = progress.modules.length;
    const done = progress.applied + 1;
    return { ...progress, phase: 'applying', total, applied: done, step: Math.min(done + 1, total) };
  }
  const listed = progress.phase === 'checking' ? MODULE_LINE.exec(line) : null;
  if (listed && !progress.modules.includes(listed[1]!)) {
    const modules = [...progress.modules, listed[1]!];
    return { ...progress, modules, step: modules.length, ...(listed[2] ? { resumed: [...progress.resumed, listed[1]!] } : {}) };
  }
  return progress;
}
