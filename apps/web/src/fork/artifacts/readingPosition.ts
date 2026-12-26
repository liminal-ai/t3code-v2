const MEDIA = "img, hr, canvas, video, iframe, textarea";
const NOT_TEXT = "script, style, template";

export type ReadingAnchor =
  | { readonly kind: "top" }
  | { readonly kind: "ratio"; readonly ratio: number }
  | {
      readonly kind: "text";
      readonly node: Text;
      readonly start: number;
      readonly end: number;
      readonly scrolledPastTopPx: number;
      readonly ratio: number;
    }
  | {
      readonly kind: "element";
      readonly element: Element;
      readonly scrolledPastTopPx: number;
      readonly heightPx: number;
      readonly ratio: number;
    };

const maxScroll = (stage: HTMLElement) => Math.max(0, stage.scrollHeight - stage.clientHeight);

const rangeRect = (node: Text, start: number, end: number) => {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  return range.getBoundingClientRect();
};

function firstVisibleCharacter(stage: HTMLElement, edge: number) {
  const walker = document.createTreeWalker(stage, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const text = node.data;
    if (!/\S/.test(text)) continue;
    const whole = rangeRect(node, 0, text.length);
    if (whole.width <= 1 && whole.height <= 1) continue;
    if (whole.bottom <= edge) continue;
    const parent = node.parentElement;
    if (!parent || parent.closest(NOT_TEXT) || getComputedStyle(parent).visibility === "hidden") {
      continue;
    }
    let low = 1;
    let high = text.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (rangeRect(node, 0, middle).bottom > edge) high = middle;
      else low = middle + 1;
    }
    let start = low - 1;
    while (start < text.length - 1 && /\s/.test(text[start]!)) start++;
    const end = start + ((text.codePointAt(start) ?? 0) > 0xffff ? 2 : 1);
    const rect = rangeRect(node, start, end);
    if (rect.height > 0 && rect.bottom > edge) return { node, start, end, top: rect.top };
  }
  return null;
}

function firstVisibleMedia(stage: HTMLElement, edge: number) {
  for (const element of stage.querySelectorAll(MEDIA)) {
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    if (rect.bottom > edge) return { element, rect };
  }
  return null;
}

export function captureReadingPosition(stage: HTMLElement): ReadingAnchor {
  if (stage.scrollTop <= 0) return { kind: "top" };
  const stageTop = stage.getBoundingClientRect().top;
  const max = maxScroll(stage);
  const ratio = max > 0 ? stage.scrollTop / max : 0;
  const text = firstVisibleCharacter(stage, stageTop + 1);
  const media = firstVisibleMedia(stage, stageTop + 1);
  if (media && (!text || media.rect.top < text.top)) {
    return {
      kind: "element",
      element: media.element,
      scrolledPastTopPx: stageTop - media.rect.top,
      heightPx: media.rect.height,
      ratio,
    };
  }
  if (text) {
    return {
      kind: "text",
      node: text.node,
      start: text.start,
      end: text.end,
      scrolledPastTopPx: stageTop - text.top,
      ratio,
    };
  }
  return { kind: "ratio", ratio };
}

function anchorTop(stage: HTMLElement, anchor: ReadingAnchor): number | null {
  if (anchor.kind === "text") {
    if (!stage.contains(anchor.node) || anchor.end > anchor.node.length) return null;
    const rect = rangeRect(anchor.node, anchor.start, anchor.end);
    return rect.height > 0 ? rect.top + anchor.scrolledPastTopPx : null;
  }
  if (anchor.kind === "element") {
    if (!stage.contains(anchor.element)) return null;
    const rect = anchor.element.getBoundingClientRect();
    const resized = anchor.heightPx > 0 && Math.abs(rect.height - anchor.heightPx) > 1;
    const into =
      resized && anchor.scrolledPastTopPx > 0
        ? (anchor.scrolledPastTopPx / anchor.heightPx) * rect.height
        : anchor.scrolledPastTopPx;
    return rect.top + into;
  }
  return null;
}

export function restoreReadingPosition(stage: HTMLElement, anchor: ReadingAnchor): void {
  if (anchor.kind === "top") {
    stage.scrollTop = 0;
    return;
  }
  const top = anchorTop(stage, anchor);
  if (top === null) {
    stage.scrollTop = Math.round(anchor.ratio * maxScroll(stage));
    return;
  }
  const scrollTop = stage.scrollTop + top - stage.getBoundingClientRect().top;
  stage.scrollTop = Math.max(0, Math.round(scrollTop));
}
