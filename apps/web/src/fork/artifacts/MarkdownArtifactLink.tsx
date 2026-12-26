/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { RegistryContext, useAtomValue } from "@effect/atom-react";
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
import { ArchiveIcon, LibraryBigIcon, RefreshCwIcon } from "lucide-react";
import { use, useContext } from "react";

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
  const registry = useContext(RegistryContext);
  const library = useAtomValue(
    home ? forkArtifactsEnvironment.library(home.environmentId, home.projectId) : NO_LIBRARY,
  );
  // A failed read can keep an earlier success, so a failure counts even with items in hand.
  const activeFailed = AsyncResult.isFailure(library);
  const items = Option.getOrNull(AsyncResult.value(library))?.items ?? null;
  const active = items ? findArtifactByKey(items, link.key) : null;
  // Only an active miss reads the archived list, so a link to an active artifact costs nothing more.
  const checksArchived = items !== null && active === null && !activeFailed;
  const archivedLibrary = useAtomValue(
    home && checksArchived
      ? forkArtifactsEnvironment.archivedLibrary(home.environmentId, home.projectId)
      : NO_LIBRARY,
  );
  const archivedFailed = checksArchived && AsyncResult.isFailure(archivedLibrary);
  const archivedItems = Option.getOrNull(AsyncResult.value(archivedLibrary))?.items ?? null;
  const archived =
    checksArchived && archivedItems ? findArtifactByKey(archivedItems, link.key) : null;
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
  // A read that failed says nothing about the artifact, so the chip offers to read again.
  if (artifact === null && (activeFailed || archivedFailed)) {
    const retrying =
      (activeFailed && library.waiting) || (archivedFailed && archivedLibrary.waiting);
    return (
      <SharedTooltipTrigger
        render={
          <ContextChip
            state="unresolved"
            render={<button type="button" disabled={retrying} />}
            aria-label={
              retrying
                ? `Retrying ${title} in ${home.projectName}`
                : `Retry loading artifact, ${title}`
            }
            data-markdown-copy={copyMarkdown}
            onClick={() =>
              forkArtifactsEnvironment.refreshProject(registry, home.environmentId, home.projectId)
            }
          >
            <RefreshCwIcon aria-hidden className={retrying ? "animate-spin" : undefined} />
            <ContextChipLabel>{`${title} · unavailable`}</ContextChipLabel>
          </ContextChip>
        }
        label={
          archivedFailed
            ? `Could not check archived artifacts in ${home.projectName}. Click to retry.`
            : `The ${home.projectName} library could not be reached. Click to retry.`
        }
      />
    );
  }
  if (
    items !== null &&
    archivedItems !== null &&
    artifact === null &&
    !library.waiting &&
    !archivedLibrary.waiting
  ) {
    return (
      <UnresolvedChip
        label={`${title} · missing`}
        tooltip={`This artifact is no longer in ${home.projectName}. It may have been deleted.`}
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
