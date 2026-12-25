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

export function openArtifactLink(link: ResolvedArtifactLink): void {
  openArtifacts({ ...link, threadId: null, threadTitle: null, presentedBy: null });
}
