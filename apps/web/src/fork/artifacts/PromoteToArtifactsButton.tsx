/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { toArtifactRequestError } from "@t3tools/client-runtime/fork/artifacts-helpers";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { LibraryBigIcon } from "lucide-react";
import { use, useState } from "react";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { forkArtifactsEnvironment } from "~/state/forkArtifacts";
import {
  ArtifactsHomeContext,
  openArtifactFromHome,
  useThreadArtifactsHome,
} from "./ArtifactsHome";

/**
 * Copies a chat attachment into the thread's project library. The attachment itself stays as
 * it was: the library keeps its own copy, with its own history.
 */
export function PromoteToArtifactsButton(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly attachmentId: string;
  readonly title: string;
  readonly variant?: "glass" | "ghost-muted";
}) {
  const contextHome = use(ArtifactsHomeContext);
  const threadHome = useThreadArtifactsHome(contextHome ? null : props.threadRef);
  const home = contextHome ?? threadHome;
  const [saving, setSaving] = useState(false);
  if (!home || home.threadId === null) return null;
  const threadId = home.threadId;
  const promote = () => {
    setSaving(true);
    return forkArtifactsEnvironment
      .clientFor(home.environmentId)
      .promote({
        projectId: home.projectId,
        threadId,
        attachmentId: props.attachmentId,
        title: props.title,
        actor: { kind: "user", label: "User", threadId },
      })
      .then(
        (saved) => {
          setSaving(false);
          const toastId = toastManager.add({
            type: "success",
            title: `Saved to ${home.projectName} artifacts`,
            description: saved.path,
            actionProps: {
              children: "Open",
              onClick: () => {
                toastManager.close(toastId);
                openArtifactFromHome(home, saved.key);
              },
            },
          });
        },
        (error: unknown) => {
          setSaving(false);
          toastManager.add({
            type: "error",
            title: "Could not save to Artifacts",
            description: toArtifactRequestError(error).message,
          });
        },
      );
  };
  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={`Save ${props.title} to Artifacts`}
          size="icon-xs"
          variant={props.variant ?? "ghost-muted"}
          disabled={saving}
          onClick={() => void promote()}
        />
      }
      label="Save to Artifacts"
      side="left"
    >
      <LibraryBigIcon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}
