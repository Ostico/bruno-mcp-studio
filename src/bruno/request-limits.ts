/**
 * How long a request may take and how many redirects it may follow, from its
 * settings block and from what its pre-request script asked for.
 *
 * Where both say something, the settings block wins. That is Bruno's rule for
 * both limits, so a collection behaves the same under `bru run`. It also looks
 * like a script being ignored, so it comes with a warning.
 */
import type { TimeoutSetting, YamlSettings } from './types.js';

const DEFAULT_TIMEOUT_MS = 30000;

/**
 * The largest delay a timer honours. Above this Node does not refuse the value:
 * it emits a TimeoutOverflowWarning and silently uses 1 ms instead, which turns
 * "wait a very long time" into "fail immediately" — the opposite of what was
 * asked for.
 */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * Reduce an authored `settings.timeout` to a delay AbortSignal.timeout will
 * accept, plus a warning when the authored value could not be honoured.
 *
 * The value comes straight from a collection file and nothing upstream of here
 * validates it, while AbortSignal.timeout accepts only a non-negative integer
 * below the timer ceiling. A fractional value, NaN, Infinity or anything past
 * the ceiling makes it throw, and it throws synchronously — so the construction
 * also has to happen inside the request's try/catch, or the RangeError escapes
 * as a rejected run instead of a failed request.
 *
 * Returning 0 means "send no signal": that is already Bruno's meaning for
 * `timeout: 0`, and it is the only honest reading of a delay too large for the
 * platform to represent.
 */
export function resolveTimeout(
  authored: TimeoutSetting | undefined,
  scripted?: number,
): { timeoutMs: number; warning?: string } {
  // 0 is not a choice here: the .bru parser writes it into every settings block.
  const isAuthored = Number(authored) > 0;
  if (scripted !== undefined && isAuthored) {
    return { ...resolveTimeout(authored), warning: settingWins('timeout', 'req.setTimeout()') };
  }
  const raw = scripted ?? authored;
  const source = scripted === undefined ? 'settings.timeout' : 'req.setTimeout()';
  // `inherit` is answered the same way an absent value is, and deliberately
  // without a warning: the authored value was honoured, not discarded. Bruno's
  // app inherits an application-level preference here; this server has no
  // preference layer, so the runner's own default is what there is to inherit.
  if (raw === undefined || raw === 'inherit') {
    return { timeoutMs: DEFAULT_TIMEOUT_MS };
  }
  const n = Number(raw);
  if (Number.isNaN(n)) {
    return {
      timeoutMs: DEFAULT_TIMEOUT_MS,
      warning: `settings.timeout is not a number; the default ${DEFAULT_TIMEOUT_MS}ms was used instead`,
    };
  }
  if (n <= 0) {
    return { timeoutMs: 0 };
  }
  if (n > MAX_TIMEOUT_MS) {
    return {
      timeoutMs: 0,
      warning:
        `${source} (${n}) is above the maximum supported ${MAX_TIMEOUT_MS}ms; ` +
        'the request was sent with no timeout',
    };
  }
  // AbortSignal.timeout rejects a fractional delay outright, so truncate rather
  // than let a `timeout: 1500.7` fail the request.
  return { timeoutMs: Math.floor(n) };
}

const DEFAULT_MAX_REDIRECTS = 5;

/**
 * Every hop is a new connection to an address the server on the other side
 * chose, so the number of them cannot be left to the file alone. 50 is curl's
 * default, well past any chain that ends.
 */
const MAX_REDIRECTS = 50;

/**
 * The most redirects to follow. Bruno's default and clamp: 5 when nothing says
 * otherwise, and 5 again in place of a negative value or one that is not a
 * number. Above the cap, the cap applies and a warning says so.
 */
export function resolveMaxRedirects(
  settings: YamlSettings | undefined,
  scripted?: number,
): { maxRedirects: number; warning?: string } {
  const authored = settings?.maxRedirects;
  // The parsers let only numbers through, NaN and Infinity among them. Number()
  // keeps a string from a caller that skipped them out of the comparisons.
  const asked = Number(authored ?? scripted ?? DEFAULT_MAX_REDIRECTS);
  const warnings: string[] = [];
  if (authored !== undefined && scripted !== undefined) {
    warnings.push(settingWins('maxRedirects', 'req.setMaxRedirects()'));
  }
  if (asked > MAX_REDIRECTS) {
    const source = authored === undefined ? 'req.setMaxRedirects()' : 'settings.maxRedirects';
    warnings.push(
      `${source} (${asked}) is above the maximum of ${MAX_REDIRECTS}; ${MAX_REDIRECTS} was used instead`,
    );
  }
  return {
    maxRedirects: asked >= 0 ? Math.min(Math.floor(asked), MAX_REDIRECTS) : DEFAULT_MAX_REDIRECTS,
    ...(warnings.length > 0 ? { warning: warnings.join('. ') } : {}),
  };
}

function settingWins(setting: string, call: string): string {
  return `settings.${setting} in the request file takes precedence over ${call}, which was not applied`;
}
