/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { LibraryBigIcon } from "lucide-react";
import type { MouseEvent } from "react";

import { Button } from "~/components/ui/button";

export const PROJECT_ARTIFACTS_MENU_ITEM = { id: "artifacts", label: "Artifacts" } as const;

export function ProjectArtifactsButton(props: {
  readonly projectName: string;
  readonly onClick: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  return (
    <Button
      size="icon-xs"
      variant="ghost-muted"
      tabIndex={-1}
      aria-hidden="true"
      title={`Artifacts for ${props.projectName}`}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={props.onClick}
    >
      <LibraryBigIcon className="size-3.5" />
    </Button>
  );
}
