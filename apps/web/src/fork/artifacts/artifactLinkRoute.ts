import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

import { openArtifacts } from "./artifactsStore";
import { viewerLinkKey } from "./model";

interface LinkProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly isScratch?: boolean | undefined;
}

export interface ResolvedArtifactLink {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly artifactKey: string;
}

/** A viewer link (`/artifacts/<projectId>/<path>?id=<artifactId>`) in the project that holds it. */
export function resolveArtifactLink(
  projects: ReadonlyArray<LinkProject>,
  link: { readonly projectId: string; readonly path: string; readonly id: string | null },
): ResolvedArtifactLink | null {
  const project = projects.find(
    (candidate) => candidate.id === link.projectId && !candidate.isScratch,
  );
  if (!project) return null;
  return {
    environmentId: project.environmentId,
    projectId: project.id,
    projectName: project.title,
    artifactKey: viewerLinkKey(link.path.replace(/^\/+|\/+$/g, ""), link.id),
  };
}

/** How long a link waits for environments still loading; an offline one may never finish. */
export const ARTIFACT_LINK_WAIT_MS = 5_000;

/**
 * Opens as soon as any loaded environment holds the project. Gives up once every environment has
 * loaded without it, or once the wait runs out while one is still pending.
 */
export function artifactLinkOutcome(input: {
  readonly link: ResolvedArtifactLink | null;
  readonly allEnvironmentsReady: boolean;
  readonly waitExpired: boolean;
}): ResolvedArtifactLink | "wait" | "missing" {
  if (input.link !== null) return input.link;
  return input.allEnvironmentsReady || input.waitExpired ? "missing" : "wait";
}

export function openArtifactLink(link: ResolvedArtifactLink): void {
  openArtifacts({ ...link, threadId: null, threadTitle: null, presentedBy: null });
}
