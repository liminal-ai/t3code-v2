import { lazy, Suspense } from "react";

import { Dialog } from "~/components/ui/dialog";
import { closeArtifacts, useArtifactsStore } from "./artifactsStore";

const ArtifactsWorkspace = lazy(() => import("./ArtifactsWorkspace"));

export function ArtifactsWorkspaceModal() {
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
