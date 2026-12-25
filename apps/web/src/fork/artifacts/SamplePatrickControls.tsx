/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ChevronDownIcon, FlaskConicalIcon } from "lucide-react";
import { use, useState, type ReactNode, type RefObject } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import type { ChatComposerHandle } from "~/components/chat/ChatComposer";
import { Button } from "~/components/ui/button";
import { useComposerDraftStore, type ComposerThreadTarget } from "~/composerDraftStore";
import { useNowSecond } from "~/hooks/useNowSecond";
import { ArtifactsHomeContext, homePlace } from "./ArtifactsHome";
import type { ArtifactsHome } from "./openFromApp";
import {
  AWAY_DELAY_MS,
  REPLY_DELAY_MS,
  SAMPLE_AGENT,
  sampleTurns,
  sendSamplePrompt,
  useSampleChatStore,
} from "./sampleChatStore";
import { isSampleAgentThread } from "./sampleData";

const SHOW_PROMPT = "Patrick, show me the Florida packing list";
const SAVE_PROMPT = "Patrick, update the trip budget with the gas estimate";
const AWAY_PROMPT = "Patrick, show me the Trip Companion";

/** The thread's home when the thread is one where the Stage 0 sample plays Patrick. */
export function useSampleAgentHome(threadRef: ScopedThreadRef | null): ArtifactsHome | null {
  const home = use(ArtifactsHomeContext);
  const shown =
    home !== null && threadRef !== null && home.thread.key === scopedThreadKey(threadRef);
  return shown && isSampleAgentThread(home.project.name, home.thread.title) ? home : null;
}

/** Hands a composer prompt the sample understands to the sample Patrick, then clears the composer. */
export function sendComposerToSample(
  home: ArtifactsHome | null,
  prompt: RefObject<string>,
  composer: RefObject<ChatComposerHandle | null>,
  draftTarget: ComposerThreadTarget,
): boolean {
  if (!home || !sendSamplePrompt(homePlace(home), prompt.current)) return false;
  prompt.current = "";
  useComposerDraftStore.getState().clearComposerContent(draftTarget);
  composer.current?.resetCursorState();
  return true;
}

function SampleBadge(props: { readonly children: ReactNode }) {
  return (
    <span className="rounded border border-dashed px-1.5 py-px text-3xs font-medium tracking-wide text-muted-foreground uppercase">
      {props.children}
    </span>
  );
}

export function SampleAgentTurns(props: { readonly home: ArtifactsHome }) {
  const key = props.home.thread.key;
  const turns = useSampleChatStore((state) => sampleTurns(state, key));
  const replying = useSampleChatStore((state) => state.pending[key] !== undefined);
  return (
    <section aria-label="Sample simulation" className="chat-content-lane flex flex-col gap-4 py-3">
      {turns.map((turn) =>
        turn.author === "you" ? (
          <article
            key={turn.id}
            aria-label="Your sample message"
            className="ms-auto flex max-w-[80%] flex-col items-end gap-1"
          >
            <SampleBadge>Sample simulation</SampleBadge>
            <p className="rounded-2xl bg-message px-3 py-2 text-message-foreground">{turn.text}</p>
          </article>
        ) : (
          <article key={turn.id} aria-label="Sample reply" className="flex flex-col gap-1">
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">{SAMPLE_AGENT}</span>
              <SampleBadge>Sample reply</SampleBadge>
            </span>
            <ChatMarkdown text={turn.text} cwd={undefined} isStreaming={false} />
          </article>
        ),
      )}
      {replying ? (
        <p role="status" className="text-xs text-muted-foreground">
          {SAMPLE_AGENT} is replying… (sample)
        </p>
      ) : null}
    </section>
  );
}

export function SampleAgentBar(props: { readonly home: ArtifactsHome }) {
  const [open, setOpen] = useState(true);
  const pending = useSampleChatStore((state) => state.pending[props.home.thread.key]);
  const nowMs = useNowSecond();
  const run = (prompt: string, delayMs = REPLY_DELAY_MS) =>
    void sendSamplePrompt(homePlace(props.home), prompt, delayMs);
  const countdown =
    pending && pending.delayMs >= AWAY_DELAY_MS
      ? Math.max(1, Math.round((pending.landsAt - nowMs) / 1000))
      : null;

  if (!open) {
    return (
      <div className="flex px-3 pt-1.5">
        <Button size="micro" variant="outline" onClick={() => setOpen(true)}>
          <FlaskConicalIcon />
          Patrick flows · sample
        </Button>
      </div>
    );
  }
  return (
    <div
      role="region"
      aria-label="Try Patrick flows (sample)"
      className="flex flex-wrap items-center gap-1.5 border-b px-3 py-1.5 text-xs"
    >
      <span className="me-1 flex items-center gap-1.5 text-muted-foreground">
        <FlaskConicalIcon aria-hidden className="size-3.5" />
        Try Patrick flows
        <SampleBadge>Stage 0 sample</SampleBadge>
      </span>
      <Button size="xs" variant="outline" onClick={() => run(SHOW_PROMPT)}>
        Ask: “{SHOW_PROMPT}”
      </Button>
      <Button size="xs" variant="outline" onClick={() => run(SAVE_PROMPT)}>
        Simulate: Patrick saves & attaches (no auto-pop)
      </Button>
      <Button
        size="xs"
        variant="outline"
        disabled={pending !== undefined}
        onClick={() => run(AWAY_PROMPT, AWAY_DELAY_MS)}
      >
        Simulate: Present while away (3s)
      </Button>
      <span role="status" className="text-muted-foreground">
        {countdown === null
          ? null
          : `Switch to another thread within ${countdown}s to test no focus-steal…`}
      </span>
      <Button
        size="icon-xs"
        variant="ghost-muted"
        className="ms-auto"
        aria-label="Collapse Patrick flows"
        onClick={() => setOpen(false)}
      >
        <ChevronDownIcon />
      </Button>
    </div>
  );
}
