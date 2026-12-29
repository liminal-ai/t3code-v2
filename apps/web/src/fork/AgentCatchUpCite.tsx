/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { useAtomValue } from "@effect/atom-react";
import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
} from "@t3tools/contracts/assistantCitations";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import {
  AssistantCitationCommentEditor,
  type AssistantCitationCommentEditorHandle,
} from "../components/chat/AssistantCitationCommentEditor";
import { AssistantSelectionMenu } from "../components/chat/AssistantSelectionMenu";
import { useClientSettings } from "../hooks/useSettings";
import { resolveShortcutCommand } from "../keybindings";
import { captureAssistantTextSelection } from "../lib/assistantTextSelection";
import { isEditableFocused } from "../lib/editableFocus";
import {
  observeSelectionActions,
  resolveSelectionToolbarPosition,
  type SelectionPoint,
} from "../lib/selectionActions";
import { primaryServerKeybindingsAtom } from "../state/server";
import { textDirection } from "../textDirection";
import type { CiteCatchUp } from "./AgentCatchUp";
import { type AgentCatchUpQuote, quoteByline } from "./agentCatchUpQuote";
import { holdAgentReentryPanel } from "./agentReentryPanel";

interface CatchUpSelection {
  readonly part: string;
  readonly text: string;
  readonly rect: DOMRect;
  readonly release: SelectionPoint | null;
}

/** The parts of the catch-up that `range` touches, in their order on screen. */
const partsIn = (source: HTMLElement, range: Range) => [
  ...new Set(
    [...source.querySelectorAll<HTMLElement>("[data-catch-up-part]")].flatMap((element) =>
      range.intersectsNode(element) ? (element.dataset.catchUpPart ?? []) : [],
    ),
  ),
];

/**
 * Cite on words selected in the catch-up inside `scroller`, with the menu, keys and dismissal of
 * a selection in a reply. `menu` goes in the panel that holds `scroller`, and that panel's keys
 * go through `onKeyDown`.
 */
export function useCatchUpSelection(scroller: HTMLElement | null, cite: CiteCatchUp) {
  const [selection, setSelection] = useState<CatchUpSelection | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const citeButtonRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the document's selection to follow the words selected in the panel
  useEffect(() => {
    if (!scroller) return;
    const clear = () => setSelection(null);
    const actions = observeSelectionActions({
      element: scroller,
      getActionElement: () => menuRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onDismiss: clear,
      onSelection: (release) => {
        const captured = captureAssistantTextSelection(scroller, document.getSelection());
        const parts = captured ? partsIn(captured.source, captured.range) : [];
        if (!captured || parts.length === 0) return clear();
        setSelection({
          part: parts.join(", "),
          text: captured.selector.text,
          rect: captured.range.getBoundingClientRect(),
          release,
        });
      },
    });
    actionsRef.current = actions;
    document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [scroller]);

  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const tooLong = selection !== null && selection.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const citeSelection = () => {
    if (selection === null || tooLong) return;
    document.getSelection()?.removeAllRanges();
    dismiss();
    cite(selection.part, selection.text);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (selection === null || event.nativeEvent.isComposing) return;
    const handled = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    if (event.key === "Escape") {
      handled();
      dismiss();
    } else if (
      event.key === "Tab" &&
      !(event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)
    ) {
      handled();
      citeButtonRef.current?.focus({ preventScroll: true });
    } else if (
      resolveShortcutCommand(event.nativeEvent, keybindings, {
        context: { editableFocus: isEditableFocused(event.target as Element) },
      }) === "chat.citeSelection"
    ) {
      handled();
      citeSelection();
    }
  };
  const place = (menu: HTMLDivElement | null) => {
    menuRef.current = menu;
    const panel = menu?.offsetParent?.getBoundingClientRect();
    if (!menu || !panel || !scroller || !selection) return;
    const bounds = scroller.getBoundingClientRect();
    const position = resolveSelectionToolbarPosition({
      bounds,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      selection: selection.rect,
      anchorLeft: selection.rect.left,
      release: selection.release,
      size: { width: menu.offsetWidth, height: menu.offsetHeight },
    });
    menu.style.left = `${position.x - panel.left}px`;
    menu.style.top = `${position.y - panel.top}px`;
  };
  return {
    onKeyDown,
    menu:
      selection === null ? null : (
        <AssistantSelectionMenu
          ref={place}
          citeButtonRef={citeButtonRef}
          className="absolute w-max max-w-full"
          tooLong={tooLong}
          onCite={citeSelection}
          onAskInSideChat={undefined}
          dismiss={dismiss}
        />
      ),
  };
}

/**
 * The comment box that Cite opens on a reply, under the words it is about. Something that would
 * close the panel saves a comment under way first, as it does there, and Escape asks. The panel
 * can also go without closing: its row leaves the sidebar, or the window gets a phone's width.
 */
export function CatchUpCommentBox(props: {
  readonly inputRef: RefObject<HTMLTextAreaElement | null>;
  readonly threadRef: ScopedThreadRef;
  readonly quote: AgentCatchUpQuote;
  readonly onSave: (comment: string) => void;
  /** Takes a comment that was neither saved nor discarded when the box went away. */
  readonly onLeftBehind: (comment: string) => void;
  readonly onCancel: () => void;
}) {
  const { inputRef, quote, threadRef } = props;
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { author, rest } = quoteByline(quote, timestampFormat);
  const editorRef = useRef<AssistantCitationCommentEditorHandle>(null);
  const comment = useRef("");
  const settled = useRef(false);
  const settingUpVoice = useRef(false);
  const save = (text: string) => {
    settled.current = true;
    props.onSave(text);
  };
  const settle = useEffectEvent((reason: string) => {
    const editor = editorRef.current;
    if (!editor) return false;
    if (settingUpVoice.current) return true;
    if (reason === "escape-key") return editor.confirmDiscard();
    if (editor.finish(save)) return true;
    if (comment.current.trim() === "") return false;
    if (comment.current.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH) return true;
    save(comment.current);
    // What the user went on to does not hide where the comment went. Anything else stays to show it.
    return reason !== "cite" && reason !== "open-thread";
  });
  const leaveBehind = useEffectEvent(() => {
    if (!settled.current && comment.current.trim() !== "") props.onLeftBehind(comment.current);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers with the panel's store for as long as a comment is under way, takes the focus as Cite's own box does, and hands over the comment when the box goes
  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
    const release = holdAgentReentryPanel((reason) => settle(reason));
    return () => {
      release();
      leaveBehind();
    };
  }, [inputRef]);
  return (
    <div
      data-testid="catch-up-comment"
      className="flex shrink-0 flex-col gap-2 border-t border-border/60 px-4 py-3"
    >
      <blockquote className="min-w-0 border-s-2 border-border ps-2.5">
        <p className="text-2xs text-muted-foreground">
          <span className="font-medium">{author}</span> · {rest}
        </p>
        <p
          dir={textDirection(quote.text)}
          className="line-clamp-4 text-xs leading-relaxed wrap-break-word whitespace-pre-line text-foreground/85"
        >
          {quote.text}
        </p>
      </blockquote>
      <AssistantCitationCommentEditor
        // The box reads only the comment and the thread from this. No such citation is ever saved.
        citation={{
          version: 1,
          ...threadRef,
          messageId: MessageId.make("agent-catch-up"),
          text: quote.text,
          start: 0,
          end: quote.text.length,
          prefix: "",
          suffix: "",
        }}
        inputRef={inputRef}
        editorRef={editorRef}
        onDraftChange={(text) => {
          comment.current = text;
        }}
        onVoiceSetupOpenChange={(open) => {
          settingUpVoice.current = open;
        }}
        keysDescription="Enter to save the comment to the draft, which sends nothing. Shift+Enter for a new line."
        onSubmit={(text) => {
          save(text);
          return true;
        }}
        onCancel={() => {
          settled.current = true;
          props.onCancel();
        }}
      />
    </div>
  );
}
