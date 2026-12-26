const BLOCKS = "h1, h2, h3, h4, h5, h6, p, li, pre, blockquote, tr, hr, figure, img";

export type ReadingAnchor =
  | { readonly kind: "top" }
  | { readonly kind: "ratio"; readonly ratio: number }
  | {
      readonly kind: "element";
      readonly element: Element;
      readonly scrolledPastTopPx: number;
      readonly heightPx: number;
      readonly ratio: number;
    };

const maxScroll = (stage: HTMLElement) => Math.max(0, stage.scrollHeight - stage.clientHeight);

export function captureReadingPosition(stage: HTMLElement): ReadingAnchor {
  if (stage.scrollTop <= 0) return { kind: "top" };
  const stageTop = stage.getBoundingClientRect().top;
  const max = maxScroll(stage);
  const ratio = max > 0 ? stage.scrollTop / max : 0;
  for (const element of stage.querySelectorAll(BLOCKS)) {
    if (element.querySelector(BLOCKS)) continue;
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    if (rect.bottom > stageTop + 1) {
      return {
        kind: "element",
        element,
        scrolledPastTopPx: stageTop - rect.top,
        heightPx: rect.height,
        ratio,
      };
    }
  }
  return { kind: "ratio", ratio };
}

export function restoreReadingPosition(stage: HTMLElement, anchor: ReadingAnchor): void {
  if (anchor.kind === "top") {
    stage.scrollTop = 0;
    return;
  }
  if (anchor.kind === "ratio" || !stage.contains(anchor.element)) {
    stage.scrollTop = Math.round(anchor.ratio * maxScroll(stage));
    return;
  }
  const rect = anchor.element.getBoundingClientRect();
  const elementTop = stage.scrollTop + rect.top - stage.getBoundingClientRect().top;
  stage.scrollTop = Math.max(0, Math.round(elementTop + offsetAfterRewrap(anchor, rect.height)));
}

function offsetAfterRewrap(
  anchor: Extract<ReadingAnchor, { kind: "element" }>,
  heightPx: number,
): number {
  const { scrolledPastTopPx, heightPx: before } = anchor;
  const rewrapped = Math.abs(heightPx - before) > 1;
  if (scrolledPastTopPx <= 0 || before <= 0 || !rewrapped) return scrolledPastTopPx;
  return (scrolledPastTopPx / before) * heightPx;
}
