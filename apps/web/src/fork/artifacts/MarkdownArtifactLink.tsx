/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { use } from "react";

import { ContextChip, ContextChipLabel, type ContextChipKind } from "~/components/ContextChip";
import { UnresolvedChip } from "~/components/contextChipParts";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { ArtifactIcon } from "./ArtifactIcon";
import { ArtifactsHomeContext, openArtifactFromHome } from "./ArtifactsHome";
import { resolveArtifactByRef, type ArtifactLink } from "./artifactLinks";
import { projectLibrary, useArtifactsStore, type ProjectInfo } from "./artifactsStore";
import { currentContent, type ArtifactKind } from "./model";

const CHIP_KINDS: Record<ArtifactKind, ContextChipKind> = {
  markdown: "file",
  site: "file",
  csv: "doc-spreadsheet",
  pdf: "doc-pdf",
  image: "image",
  file: "file",
};

function namesProject(project: ProjectInfo, name: string | null): boolean {
  return name === null || [project.key, project.name.toLowerCase()].includes(name.toLowerCase());
}

/** `label` is the link's written text; an autolink has none. */
export function MarkdownArtifactLink(props: {
  readonly link: ArtifactLink;
  readonly label: string | null;
}) {
  const { link } = props;
  const home = use(ArtifactsHomeContext);
  const artifact = useArtifactsStore((state) =>
    home && namesProject(home.project, link.project)
      ? resolveArtifactByRef(projectLibrary(state, home.project), link.ref)
      : null,
  );
  const title = props.label ?? artifact?.title ?? link.ref;
  if (!home) {
    return (
      <UnresolvedChip
        label={title}
        tooltip="Artifacts open from the thread whose project holds them."
      />
    );
  }
  if (!artifact) {
    return (
      <UnresolvedChip
        label={`${title} · missing`}
        tooltip={`This artifact is no longer in ${home.project.name}. It may have been deleted, or it lives in another project.`}
      />
    );
  }
  return (
    <SharedTooltipTrigger
      render={
        <ContextChip
          kind={CHIP_KINDS[currentContent(artifact).kind]}
          render={<button type="button" />}
          aria-label={`Artifact, ${title}`}
          onClick={() => openArtifactFromHome(home, artifact.id)}
        >
          <ArtifactIcon artifact={artifact} />
          <ContextChipLabel>{title}</ContextChipLabel>
        </ContextChip>
      }
      label={`Open in ${home.project.name} artifacts`}
    />
  );
}
