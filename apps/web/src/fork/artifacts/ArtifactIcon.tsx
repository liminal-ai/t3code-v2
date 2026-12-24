import {
  AppWindowIcon,
  FileIcon,
  FileImageIcon,
  FileTextIcon,
  FileTypeIcon,
  ListChecksIcon,
  Table2Icon,
} from "lucide-react";

import { cn } from "~/lib/utils";
import { currentContent, hasTasks, type Artifact } from "./model";

const ICONS = {
  markdown: FileTextIcon,
  checklist: ListChecksIcon,
  site: AppWindowIcon,
  csv: Table2Icon,
  pdf: FileTypeIcon,
  image: FileImageIcon,
  file: FileIcon,
};

export function ArtifactIcon(props: { readonly artifact: Artifact; readonly className?: string }) {
  const content = currentContent(props.artifact);
  const Icon =
    ICONS[content.kind === "markdown" && hasTasks(content.body) ? "checklist" : content.kind];
  return <Icon aria-hidden className={cn("size-4 shrink-0", props.className)} />;
}
