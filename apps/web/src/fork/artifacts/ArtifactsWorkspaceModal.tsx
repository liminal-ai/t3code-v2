import { useAtomMount } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as Stream from "effect/Stream";
import { lazy, Suspense, useEffect } from "react";

import { Dialog } from "~/components/ui/dialog";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { liveArtifactEvents } from "./artifactsClient";
import {
  closeArtifacts,
  handleArtifactEvent,
  setForegroundThread,
  useArtifactsStore,
} from "./artifactsStore";

const ArtifactsWorkspace = lazy(() => import("./ArtifactsWorkspace"));

/** One subscription per environment, shared by every view of its artifacts. */
const artifactEventsAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) =>
      liveArtifactEvents(environmentId).pipe(
        Stream.tap((event) =>
          Effect.sync(() => handleArtifactEvent(get.registry, environmentId, event)),
        ),
      ),
    )
    .pipe(Atom.withLabel(`fork-artifacts:events:${environmentId}`)),
);

function ArtifactEvents(props: { readonly environmentId: EnvironmentId }) {
  useAtomMount(artifactEventsAtom(props.environmentId));
  return null;
}

export function ArtifactEventSubscriptions() {
  const environmentIds = useConnectedEnvironmentIds();
  return environmentIds.map((environmentId) => (
    <ArtifactEvents key={environmentId} environmentId={environmentId} />
  ));
}

/** `foregroundThread` is the thread on screen, which alone may have an agent present to it. */
export function ArtifactsWorkspaceModal(props: {
  readonly foregroundThread?: ScopedThreadRef | null;
}) {
  const environmentId = props.foregroundThread?.environmentId ?? null;
  const threadId = props.foregroundThread?.threadId ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the thread on screen to the store, where an agent's presentation checks it, and clears it on unmount
  useEffect(() => {
    setForegroundThread(
      environmentId === null || threadId === null ? null : { environmentId, threadId },
    );
    return () => setForegroundThread(null);
  }, [environmentId, threadId]);
  const open = useArtifactsStore((state) => state.open);
  const target = useArtifactsStore((state) => state.target);
  const session = useArtifactsStore((state) => state.session);
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : closeArtifacts())}>
      {target ? (
        <Suspense fallback={null}>
          <ArtifactsWorkspace key={session} target={target} />
        </Suspense>
      ) : null}
    </Dialog>
  );
}
