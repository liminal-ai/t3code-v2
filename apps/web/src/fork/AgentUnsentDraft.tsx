/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { assistantCitationLabel } from "@t3tools/shared/assistantCitations";
import { lazy, Suspense } from "react";

import { useComposerThreadDraft } from "../composerDraftStore";
import { Note } from "./ReentryParts";

// The sidebar loads before any thread does, and only this needs a thread's Markdown.
const ChatMarkdown = lazy(() => import("../components/ChatMarkdown"));

/**
 * All of an agent's unsent message, to read where its thread cannot show it: a question to answer
 * takes the message box until it is answered.
 */
export function AgentUnsentDraft({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const { prompt, replyTo } = useComposerThreadDraft(threadRef);
  return (
    <section
      aria-label="Unsent message"
      // Focusable, so that the arrow keys can scroll a long one.
      tabIndex={0}
      className="flex max-h-56 shrink-0 flex-col gap-2 overflow-y-auto overscroll-contain border-t border-border/60 px-4 py-3 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <Note>Not sent. The agent’s question has its message box until you answer.</Note>
      {replyTo === null ? null : (
        <Note>In reply to “{assistantCitationLabel(replyTo.citation)}”</Note>
      )}
      <Suspense fallback={<p className="text-xs whitespace-pre-wrap">{prompt}</p>}>
        <ChatMarkdown
          text={prompt}
          cwd={undefined}
          threadRef={threadRef}
          className="text-xs"
          lineBreaks
          parseRawHtml={false}
          renderContextReference={({ label }) => label}
        />
      </Suspense>
    </section>
  );
}
