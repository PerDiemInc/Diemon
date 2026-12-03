/**
 * Redaction of secrets and personal data from every log, report and tool result Diemon writes.
 *
 * Two layers:
 *  1. Known values: every value of the files listed in `safety.secrets` (a `.env`), every `${VAR}`
 *     substituted into the sign-in macro, and anything typed by the agent this session are
 *     registered with `registerSecret` and replaced wherever they appear.
 *  2. Shapes: credentials by the name they travel under (Authorization headers, `password=...`,
 *     `"api_key": "..."`), bearer tokens, JWTs, well-known API key prefixes, private keys, email
 *     addresses and payment card numbers (Luhn-checked).
 *
 * Redaction is applied BEFORE text is cut to a length, so a cut can never leave half a secret.
 */

export const MARKERS = {
  token: '[redacted-token]',
  secret: '[redacted-secret]',
  email: '[redacted-email]',
  card: '[redacted-card]',
} as const;

/** Values shorter than this are not registered: they would match too much ordinary text. */
export const MIN_SECRET_CHARS = 6;

const KNOWN = new Set<string>();

/** Registers a value to be removed from everything redacted from now on (in this process). Short values are ignored. */
export function registerSecret(value: string): void {
  const v = value.trim();
  if (v.length >= MIN_SECRET_CHARS) KNOWN.add(v);
}

/** For tests. */
export function clearRegisteredSecrets(): void {
  KNOWN.clear();
}

export function registeredSecretCount(): number {
  return KNOWN.size;
}

const SECRET_KEY = String.raw`[\w-]*(?:token|secret|password|passwd|pwd|credentials?|api[_-]?key|private[_-]?key|access[_-]?key|client[_-]?secret)`;

/** `"password": "x"`, `'token': 'x'`, `password: "x"`. */
const KEY_QUOTED = new RegExp(String.raw`(["']?)(?<![\w-])(${SECRET_KEY})\1(\s*[:=]\s*)(["'])((?:[^"'\\\r\n]|\\.)*)\4`, 'gi');
/** `password=x` (query strings, env lines, form bodies). */
const KEY_BARE = new RegExp(String.raw`(?<![\w-])(${SECRET_KEY})(=)(?!\[redacted-)([^\s&"'\x60;,<>)\]}\\]+)`, 'gi');
/** `password: x` at the start of a line (YAML, headers). */
const KEY_COLON = new RegExp(String.raw`^([ \t]*(?:-[ \t]+)?(?:export[ \t]+)?)(${SECRET_KEY})([ \t]*:[ \t]+)(?!\[redacted-)(\S+)`, 'gim');
const AUTH_HEADER = /((?:proxy-)?authorization|x-api-key)(["']?\s*[:=]\s*["']?)(?:(bearer|basic|token|digest)\s+)?([^\s"',;]+)/gi;
const COOKIE_HEADER = /\b((?:set-)?cookie)(["']?\s*[:=]\s*["']?)([\w.%-]+=[^\r\n"']*)/gi;
const BEARER = /\b(bearer\s+)[\w\-.~+/]{8,}=*/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{5,2048}\.[A-Za-z0-9_-]{5,2048}\.[A-Za-z0-9_-]{0,2048}/g;
const API_KEY = new RegExp(
  `(?<![A-Za-z0-9])(?:${[
    '(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}',
    'whsec_[A-Za-z0-9]{8,}',
    'sk-ant-[A-Za-z0-9_-]{8,}',
    'sk-[A-Za-z0-9_-]{20,}',
    'AKIA[0-9A-Z]{16}',
    'gh[pousr]_[A-Za-z0-9]{20,}',
    'github_pat_[A-Za-z0-9_]{20,}',
    'xox[abprs]-[A-Za-z0-9-]{10,}',
    'AIza[0-9A-Za-z_-]{30,}',
  ].join('|')})`,
  'g',
);
const PEM = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const URL_PASSWORD = /([A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:@/?#]*:)([^\s@/?#]+)(@)/g;
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.([A-Za-z]{2,})(?![A-Za-z])/g;
const FILE_SUFFIX = /^(?:png|jpe?g|gif|webp|svg|js|ts|json|txt|css|html|xml|ya?ml|lock|log|map|pdf|plist|swift|kt|gradle|rb)$/i;
const CARD = /(?<![\w.-])\d(?:[ -]?\d){12,18}(?![\w-])/g;

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

const NOT_A_VALUE = /^(?:true|false|null|undefined|none|required|optional|string|\*+|)$/i;

function redactShapes(text: string): string {
  return text
    .replace(PEM, MARKERS.secret)
    .replace(AUTH_HEADER, (m, name: string, sep: string, scheme: string | undefined, value: string) =>
      value.startsWith('[redacted-') ? m : `${name}${sep}${scheme === undefined ? '' : `${scheme} `}${MARKERS.token}`,
    )
    .replace(COOKIE_HEADER, (_m, name: string, sep: string) => `${name}${sep}${MARKERS.secret}`)
    .replace(URL_PASSWORD, (m, head: string, pw: string, at: string) => (pw.startsWith('[redacted-') ? m : `${head}${MARKERS.secret}${at}`))
    .replace(KEY_QUOTED, (m, q: string, key: string, sep: string, quote: string, value: string) =>
      NOT_A_VALUE.test(value) || value.startsWith('[redacted-') ? m : `${q}${key}${q}${sep}${quote}${MARKERS.secret}${quote}`,
    )
    .replace(KEY_BARE, (m, key: string, eq: string, value: string) => (NOT_A_VALUE.test(value) ? m : `${key}${eq}${MARKERS.secret}`))
    .replace(KEY_COLON, (m, lead: string, key: string, sep: string, value: string) => (NOT_A_VALUE.test(value) ? m : `${lead}${key}${sep}${MARKERS.secret}`))
    .replace(BEARER, `$1${MARKERS.token}`)
    .replace(JWT, MARKERS.token)
    .replace(API_KEY, MARKERS.secret)
    .replace(EMAIL, (m, tld: string) => (FILE_SUFFIX.test(tld) ? m : MARKERS.email))
    .replace(CARD, (m) => {
      const digits = m.replace(/\D/g, '');
      return digits.length >= 13 && digits.length <= 19 && luhn(digits) ? MARKERS.card : m;
    });
}

function redactKnown(text: string): string {
  if (KNOWN.size === 0) return text;
  let out = text;
  for (const secret of [...KNOWN].sort((a, b) => b.length - a.length)) {
    if (out.includes(secret)) out = out.split(secret).join(MARKERS.secret);
  }
  return out;
}

/** Text with known secret values and secret-looking shapes replaced by markers. */
export function redact(text: string): string {
  if (typeof text !== 'string' || text === '') return text;
  return redactShapes(redactKnown(text));
}

/** Redacts every string inside a JSON-like value (keys too), returning a copy. */
export function redactDeep<T>(value: T, depth = 0): T {
  if (depth > 60) return value;
  if (typeof value === 'string') return redact(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1)) as T;
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[redact(k)] = redactDeep(v, depth + 1);
    return out as T;
  }
  return value;
}

/** Removes the given values (typed text) from a string; returns `[withheld]` if nothing else would remain. */
export function scrub(text: string, values: readonly string[]): string {
  let out = text;
  for (const v of [...values].filter((x) => x.length > 0).sort((a, b) => b.length - a.length)) {
    if (out.includes(v)) out = out.split(v).join('[typed text]');
  }
  return out;
}
