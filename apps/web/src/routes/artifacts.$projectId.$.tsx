/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import {
  ARTIFACT_LINK_WAIT_MS,
  artifactLinkOutcome,
  resolveArtifactLink,
} from "@t3tools/client-runtime/fork/artifacts-links";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { toastManager } from "../components/ui/toast";
import { openArtifactLink } from "../fork/artifacts/artifactLinkRoute";
import { useAllEnvironmentProjectSnapshotsReady, useProjects } from "../state/entities";

function ArtifactLinkRouteView() {
  const { projectId, _splat } = Route.useParams();
  const { id } = Route.useSearch();
  const projects = useProjects();
  const ready = useAllEnvironmentProjectSnapshotsReady();
  const navigate = useNavigate();
  const [waitExpired, setWaitExpired] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer that stops waiting for an environment that may never finish loading
  useEffect(() => {
    const timer = window.setTimeout(() => setWaitExpired(true), ARTIFACT_LINK_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, []);
  const outcome = artifactLinkOutcome({
    link: resolveArtifactLink(projects, { projectId, path: _splat ?? "", id: id ?? null }),
    allEnvironmentsReady: ready,
    waitExpired,
  });
  const environmentId = typeof outcome === "string" ? null : outcome.environmentId;
  const projectName = typeof outcome === "string" ? "" : outcome.projectName;
  const artifactKey = typeof outcome === "string" ? "" : outcome.artifactKey;
  const missing = outcome === "missing";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the link to the library once its project's environment is known, then leaves this route for the chat
  useEffect(() => {
    if (environmentId === null && !missing) return;
    if (environmentId === null) {
      toastManager.add({
        type: "error",
        title: "That artifact's project is not available",
        description:
          "Open the link in the T3 that holds its project, or try again once it is online.",
      });
    } else {
      openArtifactLink({
        environmentId,
        projectId: ProjectId.make(projectId),
        projectName,
        artifactKey,
      });
    }
    void navigate({ to: "/", replace: true });
  }, [environmentId, projectId, projectName, artifactKey, missing, navigate]);
  return null;
}

export const Route = createFileRoute("/artifacts/$projectId/$")({
  validateSearch: (search: Record<string, unknown>): { readonly id?: string } =>
    typeof search.id === "string" && search.id.length > 0 ? { id: search.id } : {},
  beforeLoad: async ({ context }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
  },
  component: ArtifactLinkRouteView,
});
