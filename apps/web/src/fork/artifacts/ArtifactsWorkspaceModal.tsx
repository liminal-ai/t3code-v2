import { lazy, Suspense, useEffect } from "react";

import { Dialog } from "~/components/ui/dialog";
import { closeArtifacts, setForegroundThread, useArtifactsStore } from "./artifactsStore";

const ArtifactsWorkspace = lazy(() => import("./ArtifactsWorkspace"));

/** `foregroundThreadKey` is the thread on screen, which alone may have an agent present to it. */
export function ArtifactsWorkspaceModal(props: { readonly foregroundThreadKey?: string | null }) {
  const foreground = props.foregroundThreadKey ?? null;
  const open = useArtifactsStore((state) => state.open);
  const target = useArtifactsStore((state) => state.target);
  const session = useArtifactsStore((state) => state.session);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the thread on screen to the store, where an agent's presentation checks it
  useEffect(() => {
    setForegroundThread(foreground);
    return () => setForegroundThread(null);
  }, [foreground]);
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
