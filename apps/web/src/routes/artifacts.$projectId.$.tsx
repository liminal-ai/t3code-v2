/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

import { toastManager } from "../components/ui/toast";
import { openArtifactLink, resolveArtifactLink } from "../fork/artifacts/artifactLinkRoute";
import { useAllEnvironmentProjectSnapshotsReady, useProjects } from "../state/entities";

function ArtifactLinkRouteView() {
  const { projectId, _splat } = Route.useParams();
  const { id } = Route.useSearch();
  const projects = useProjects();
  const ready = useAllEnvironmentProjectSnapshotsReady();
  const navigate = useNavigate();
  const link = resolveArtifactLink(projects, { projectId, path: _splat ?? "", id: id ?? null });
  const environmentId = link?.environmentId ?? null;
  const projectName = link?.projectName ?? "";
  const artifactKey = link?.artifactKey ?? "";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the link to the library once its project's environment is known, then leaves this route for the chat
  useEffect(() => {
    if (environmentId === null && !ready) return;
    if (environmentId === null) {
      toastManager.add({
        type: "error",
        title: "That artifact's project is not here",
        description: "Open the link in the T3 that holds its project.",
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
  }, [environmentId, projectId, projectName, artifactKey, ready, navigate]);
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
