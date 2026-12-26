import type { ResolvedArtifactLink } from "@t3tools/client-runtime/fork/artifacts-links";
import { openArtifacts } from "./artifactsStore";

export function openArtifactLink(link: ResolvedArtifactLink): void {
  openArtifacts({
    ...link,
    threadId: null,
    threadTitle: null,
    presentedBy: null,
    openMode: "focused",
  });
}
