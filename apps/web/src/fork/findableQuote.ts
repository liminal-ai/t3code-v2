// Three to twelve words with nothing between them that markdown could take out.
const PLAIN_WORDS =
  /(?<=^|\s)\p{L}[\p{L}\p{N}'’-]*(?:,? \p{L}[\p{L}\p{N}'’-]*){2,11}(?=[\s.,;:!?]|$)/gmu;
// Anything up to the next mark, for a reply of a few words or one without spaces.
const UNMARKED = /[\p{L}\p{N}][^*_`[\]<>|\\~&$\n]{0,119}/gu;

const FENCED_CODE = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1|(?![\s\S]))/gmu;
const LINK_TARGET = /\]\([^)\n]*\)/gu;
// Images, tags, entities, and the paths and URLs that can render as a short link.
const RENDERED_OTHERWISE = /!\[[^\]\n]*\]|<[^>\n]*>|&#?\w+;|(?<!\S)\S*\/\S*/gu;
const BLOCK_MARKERS = /^[ \t]*(?:(?:>|#{1,6}|[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)+/gmu;
const MARKS = /[*_`~#>|[\]\\]/gu;

/**
 * Words of a markdown reply for a quote link to find in the rendered thread, or null when it has
 * none. The link warns that the quote changed unless its words appear exactly once.
 */
export function findableQuote(markdown: string): string | null {
  const linkless = markdown.replaceAll(LINK_TARGET, "]");
  // Close to the rendered text, code included, which is where the link counts matches.
  const rendered = linkless.replaceAll(MARKS, "").replaceAll(/\s+/gu, " ");
  const prose = linkless
    .replaceAll(FENCED_CODE, "\n")
    .replaceAll(RENDERED_OTHERWISE, "|")
    .replaceAll(BLOCK_MARKERS, "");
  const isFindable = (words: string) =>
    rendered.includes(words) && rendered.indexOf(words) === rendered.lastIndexOf(words);
  const opening = Array.from(prose.matchAll(PLAIN_WORDS), ([words]) => words).find(isFindable);
  if (opening !== undefined) return opening;
  const unmarked = Array.from(prose.matchAll(UNMARKED), ([words]) => words.trim());
  return unmarked.sort((left, right) => right.length - left.length).find(isFindable) ?? null;
}
