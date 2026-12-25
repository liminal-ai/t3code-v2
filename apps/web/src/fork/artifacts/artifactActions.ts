import type { ArtifactSummary } from "@t3tools/contracts/fork/artifacts";

import type { ArtifactsClient } from "./artifactsClient";
import { downloadFileName } from "./model";

function withSearchParam(path: string, name: string, value: string): string {
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}${encodeURIComponent(name)}=${encodeURIComponent(value)}`;
}

function siteZipPath(artifact: Pick<ArtifactSummary, "directPath">): string {
  return withSearchParam(artifact.directPath, "format", "zip");
}

function clickDownload(href: string, fileName: string): void {
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = fileName;
  anchor.rel = "noopener";
  anchor.click();
}

/**
 * A site downloads as the server's `.zip` of its folder; any other artifact through a
 * download grant, which needs no session on the page that follows it.
 */
export async function downloadArtifact(
  client: ArtifactsClient,
  artifact: ArtifactSummary,
  revision: string | null = null,
): Promise<void> {
  const fileName = downloadFileName(artifact);
  if (artifact.kind === "site") {
    const path =
      revision === null
        ? siteZipPath(artifact)
        : withSearchParam(siteZipPath(artifact), "rev", revision);
    const url = URL.createObjectURL(await client.fetchDirect(path));
    clickDownload(url, fileName);
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
    return;
  }
  const url = await client.deliveryUrl({
    projectId: artifact.projectId,
    key: artifact.key,
    disposition: "download",
    ...(revision === null ? {} : { revision }),
  });
  clickDownload(url, fileName);
}
