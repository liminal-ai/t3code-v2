/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { useAtomValue } from "@effect/atom-react";
import type { ArtifactRequestError } from "@t3tools/client-runtime/fork/artifacts-helpers";
import {
  artifactMarkdownLink,
  findArtifactByKey,
  type ArtifactLink,
} from "@t3tools/client-runtime/fork/artifacts-links";
import type { ArtifactKind, ArtifactListResult } from "@t3tools/contracts/fork/artifacts";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { ArchiveIcon, LibraryBigIcon } from "lucide-react";
import { use } from "react";

import { ContextChip, ContextChipLabel, type ContextChipKind } from "~/components/ContextChip";
import { UnresolvedChip } from "~/components/contextChipParts";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { forkArtifactsEnvironment } from "~/state/forkArtifacts";
import {
  ArtifactsHomeContext,
  openArtifactFromHome,
  useThreadArtifactsHome,
} from "./ArtifactsHome";

const CHIP_KINDS: Record<ArtifactKind, ContextChipKind> = {
  markdown: "file",
  html: "file",
  site: "file",
  image: "image",
  pdf: "doc-pdf",
  csv: "doc-spreadsheet",
  json: "file",
  text: "file",
  binary: "file",
};

const NO_LIBRARY = Atom.make(AsyncResult.initial<ArtifactListResult, ArtifactRequestError>(true));

/** `label` is the link's written text; an autolink has none. */
export function MarkdownArtifactLink(props: {
  readonly link: ArtifactLink;
  readonly label: string | null;
  readonly threadRef: ScopedThreadRef | null;
}) {
  const { link } = props;
  const contextHome = use(ArtifactsHomeContext);
  const threadHome = useThreadArtifactsHome(contextHome ? null : props.threadRef);
  const home = contextHome ?? threadHome;
  const library = useAtomValue(
    home ? forkArtifactsEnvironment.library(home.environmentId, home.projectId) : NO_LIBRARY,
  );
  const items = Option.getOrNull(AsyncResult.value(library))?.items ?? null;
  const active = items ? findArtifactByKey(items, link.key) : null;
  // Only an active miss reads the archived list, so a link to an active artifact costs nothing more.
  const archivedLibrary = useAtomValue(
    home && items !== null && active === null
      ? forkArtifactsEnvironment.archivedLibrary(home.environmentId, home.projectId)
      : NO_LIBRARY,
  );
  const archivedItems = Option.getOrNull(AsyncResult.value(archivedLibrary))?.items ?? null;
  const archived =
    active === null && archivedItems ? findArtifactByKey(archivedItems, link.key) : null;
  const artifact = active ?? archived;
  const title = props.label ?? artifact?.title ?? link.key;
  const copyMarkdown = artifactMarkdownLink(title, link.href);
  if (!home) {
    return (
      <UnresolvedChip
        label={title}
        tooltip="Artifacts open from a thread whose project holds them."
        copyMarkdown={copyMarkdown}
      />
    );
  }
  const unreachable = items === null && AsyncResult.isFailure(library);
  const archivedSettled = archivedItems !== null || AsyncResult.isFailure(archivedLibrary);
  if (unreachable || (items !== null && artifact === null && archivedSettled)) {
    return (
      <UnresolvedChip
        label={`${title} · missing`}
        tooltip={
          unreachable
            ? `The ${home.projectName} library could not be reached.`
            : `This artifact is no longer in ${home.projectName}. It may have been deleted.`
        }
        copyMarkdown={copyMarkdown}
      />
    );
  }
  const noun = archived ? "Archived artifact" : "Artifact";
  const ChipIcon = archived ? ArchiveIcon : LibraryBigIcon;
  return (
    <SharedTooltipTrigger
      render={
        <ContextChip
          kind={artifact ? CHIP_KINDS[artifact.kind] : "file"}
          render={<button type="button" />}
          aria-label={`${noun}, ${title}`}
          data-markdown-copy={copyMarkdown}
          onClick={() => openArtifactFromHome(home, artifact?.key ?? link.key)}
        >
          <ChipIcon aria-hidden />
          <ContextChipLabel>{title}</ContextChipLabel>
        </ContextChip>
      }
      label={
        artifact
          ? `${noun} in ${home.projectName} · ${artifact.path}`
          : `${noun} in ${home.projectName}`
      }
    />
  );
}
