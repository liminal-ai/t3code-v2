/**
 * Whether typed text probably holds a credential (LH-424). A no is not proof: a password with no
 * name beside it reads as prose. It runs on the server's one thread, so every repeat has a bound.
 */

// Shapes after `telemetryScrub.ts` and thread-lake's `core.redact` v10.
const SHAPES: ReadonlyArray<RegExp> = [
  /-----(?:BEGIN|END) [A-Z ]{0,40}PRIVATE KEY/,
  // A cut one still counts, so its header alone is enough.
  /eyJ[\w-]{16,}/,
  // The digit keeps names such as `npm_config_registry` out.
  /(?<![A-Za-z0-9])(?:sk-|[prs]k_(?:live|test)_|gh[pousr]_|github_pat_|glpat-|xox[a-z]-|xapp-|npm_|hf_|xai-|lin_(?:api|oauth)_|tskey-|AIza|AKIA|ASIA)(?=[\w-]{0,40}\d)[\w-]{8,}/,
  // TypeSafe's keys, and two hex and alphanumeric halves joined by a dot.
  /apikey_[0-9a-f]{8,}/i,
  /\b[0-9a-f]{32}\.[A-Za-z0-9]{16}\b/,
  // `user:password@`, or a long token alone. `ssh://git@host` is neither.
  /\b[a-z][a-z0-9+.-]{0,20}:\/\/(?:[^\s/:@]{0,200}:[^\s/@]{1,200}|(?=[^\s/@]{0,200}\d)[^\s/@]{16,200})@/i,
  /[?#&](?:key|sig|signature)=[^\s&#]{8,}/i,
  /\b(?:set-)?cookie["']?\s{0,3}:\s{0,3}["']?[^\s=;"']{1,100}=[^\s;"']{4,}/i,
  // `Bearer x` and `Basic x` anywhere, and any other scheme in the header itself.
  /(?:\b(?:bearer|basic)|\bauthorization["']?\s{0,3}:\s{0,3}["']?\w{1,20})\s{1,3}(?:(?=[^\s"',;]{0,200}\d)[^\s"',;<$]{12,}|(?=[^\s"',;]{0,200}[a-z][A-Z])[^\s"',;<$]{16,})/i,
  // curl's `-u user:password`, not docker's `-u 1000:1000`.
  /(?:^|\s)(?:-u|--user)[= ]{1,3}["']?(?!\d+:\d+\b)[^\s:"']{1,100}:[^\s"'$<]{3,}/,
];

// The value sits in a lookahead, so a name inside it is still read as a name.
const NAME = String.raw`(pass(?:word|wd|phrase|code)|pwd|secret|token|credential|authorization|(?:api|access|private|secret|signing|encryption|auth|service|ssh|master)[ _-]?key|_key|_pass)s?(?:[_-][\w-]{0,40})?`;
const VALUE = String.raw`(?=([^\s"'\\,;&]{1,200}))`;
const ASSIGNED = new RegExp(
  String.raw`${NAME}(["'\\]{0,4})(?:\s{0,3}(=(?![=>])|:)|(?:\s{1,3}(?:is|was)\b|['’]s\b):?)\s{0,8}(["'\\]{0,4})${VALUE}`,
  "gi",
);
const FLAG = new RegExp(
  String.raw`--[\w-]{0,40}(?:password|passwd|secret|token|api-?key)[\w-]{0,40}\s{1,8}["']?${VALUE}`,
  "gi",
);

// References, placeholders, paths and words that say what is wrong with a credential.
const NOT_A_VALUE = new RegExp(
  `^(?:${[
    String.raw`\$\{?[a-z_]\w*\}?`,
    String.raw`%\w+%`,
    String.raw`[<[({]+[a-z_ .-]*[>\])}]*`,
    String.raw`\*+|x{3,}|\.{3}|…`,
    String.raw`your\W[\w-]*`,
    String.raw`[a-z_]+(?:\.[a-z_]+)*\(.*`,
    String.raw`[a-z_]+(?:\.[a-z_]+)+`,
    String.raw`(?:~|\.{1,2})?/(?:[\w.-]+/)*[\w.-]*`,
    "true|false|null|nil|none|undefined|unset|empty|missing|required|optional|invalid|expired",
    "revoked|rejected|redacted|unauthorized|forbidden|failed|broken|wrong",
  ].join("|")})$`,
  "i",
);
const isNumber = (value: string) => /^-?\d+(?:\.\d+)?%?$/.test(value);

// What a sentence says about a password rather than what it is.
const ABOUT_A_PASSWORD =
  /^(?:\w+(?:ed|ing|able|ible)|(?:in)?correct|reset|fine|okay|good|weak|strong|short|long|easy|hard|gone|there|here|hidden|kept|sent|shown|lost|given|known|unknown|stale|blank|same|different|ready|back|safe|(?:in)?secure|public|private|this|that|what|mine|yours|theirs|nowhere|somewhere|always|never|still|again|also|only|just|plain|text|plaintext|visible|valid|not)$/i;

/** Reads as a made-up string and not as a word: letters with digits, a mark inside it, or length. */
const looksMadeUp = (value: string, shortest: number) =>
  value.length >= shortest &&
  ((/[a-z]/i.test(value) && /\d/.test(value)) || /\w[!#$%^*+]/.test(value) || value.length >= 24);

export const holdsLikelySecret = (text: string): boolean => {
  if (SHAPES.some((shape) => shape.test(text))) return true;
  for (const [, raw = ""] of text.matchAll(FLAG)) {
    const value = raw.replace(/[.:!?)\]}]+$/, "");
    if (!NOT_A_VALUE.test(value) && !value.startsWith("-") && looksMadeUp(value, 6)) return true;
  }
  for (const match of text.matchAll(ASSIGNED)) {
    const [all, name = "", nameQuote, mark, valueQuote, raw = ""] = match;
    // `primary_key` and `cache_key` are ordinary, and `STRIPE_KEY` is not.
    if (name === "_key") continue;
    const value = raw.replace(/^`|[`.:!?)\]}]+$/g, "");
    if (value.length < 4 || NOT_A_VALUE.test(value)) continue;
    const password = /^_?(?:pass|pwd)/i.test(name);
    if (isNumber(value)) {
      // Token counts are common, and a password of digits is too.
      if (password && mark !== undefined) return true;
      continue;
    }
    const start = match.index + all.length;
    const line = text.slice(
      Math.max(text.lastIndexOf("\n", match.index) + 1, match.index - 60),
      match.index,
    );
    const aloneOnItsLine =
      /^[\w.-]*$/.test(line) &&
      /^["',;]*(?:\n|$)/.test(text.slice(start + raw.length, start + raw.length + 4));
    // `name=value`, a quoted pair or a `name: value` line is configuration. The rest may be prose,
    // such as "the token: still broken" or "the password is required".
    if (mark === "=" || (mark === ":" && (nameQuote || valueQuote || aloneOnItsLine))) return true;
    if (looksMadeUp(value, password ? 6 : 8)) return true;
    // "The password is swordfish": a quoted word, or one that ends its clause and says nothing
    // about the password.
    const after = text.slice(start + raw.length, start + raw.length + 12);
    const endsClause =
      raw !== value ||
      /^(?:["'\\,;]|\s*$|[ \t]*\n|\s+(?:and|but|so|for|on|if|or|then)\b)/i.test(after);
    if (password && (valueQuote || (endsClause && !ABOUT_A_PASSWORD.test(value)))) return true;
  }
  return false;
};
