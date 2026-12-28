// Three to twelve words with nothing between them that markdown could take out or a link could
// shorten. Block markers, emphasis, code, paths and URLs all break the run.
const PLAIN_WORDS =
  /(?<=^|\s)\p{L}[\p{L}\p{N}'’-]*(?:,? \p{L}[\p{L}\p{N}'’-]*){2,11}(?=[\s.,;:!?]|$)/gmu;
const OPENING_WORDS = /[\p{L}\p{N}][^*_`[\]<>|\\~\n]{0,119}/u;
const FENCED_CODE = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1|(?![\s\S]))/gmu;

/**
 * Words of a markdown reply for a quote link to find in the rendered thread, or null when it has
 * none. The link warns that the quote changed unless its words appear exactly once.
 */
export function findableQuote(markdown: string): string | null {
  const prose = markdown.replaceAll(FENCED_CODE, "\n");
  for (const [words] of prose.matchAll(PLAIN_WORDS)) {
    if (markdown.indexOf(words) === markdown.lastIndexOf(words)) return words;
  }
  return OPENING_WORDS.exec(prose)?.[0].trim() ?? null;
}
