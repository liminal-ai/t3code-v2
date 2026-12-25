import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { createContext, type ReactNode } from "react";

import { openArtifacts, type ThreadPlace } from "./artifactsStore";
import { useThreadArtifactsHome, type ArtifactsHome } from "./openFromApp";

export const ArtifactsHomeContext = createContext<ArtifactsHome | null>(null);

export function ThreadArtifactsHome(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly children: ReactNode;
}) {
  const home = useThreadArtifactsHome(props.threadRef);
  return <ArtifactsHomeContext value={home}>{props.children}</ArtifactsHomeContext>;
}

export function homePlace(home: ArtifactsHome): ThreadPlace {
  return { project: home.project, thread: home.thread, projectThreads: home.readProjectThreads() };
}

export function openArtifactFromHome(home: ArtifactsHome, artifactId: string): void {
  openArtifacts({ ...homePlace(home), artifactId });
}
