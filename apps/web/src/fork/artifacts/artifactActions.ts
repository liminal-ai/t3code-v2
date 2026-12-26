import type { ForkArtifactsClient } from "@t3tools/client-runtime/fork/artifacts-client";
import { downloadFileName } from "@t3tools/client-runtime/fork/artifacts-model";
import type { ArtifactSummary } from "@t3tools/contracts/fork/artifacts";

/**
 * Downloads through a download grant, which needs no session on the page that follows it, so it
 * works over every connection. A site's grant answers with the `.zip` of its folder.
 */
export async function downloadArtifact(
  client: ForkArtifactsClient,
  artifact: ArtifactSummary,
  revision: string | null = null,
): Promise<void> {
  const url = await client.deliveryUrl({
    projectId: artifact.projectId,
    key: artifact.key,
    disposition: "download",
    ...(revision === null ? {} : { revision }),
  });
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = downloadFileName(artifact);
  anchor.rel = "noopener";
  anchor.click();
}
