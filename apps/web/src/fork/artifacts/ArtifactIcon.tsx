import type { ArtifactKind } from "@t3tools/contracts/fork/artifacts";
import {
  AppWindowIcon,
  BracesIcon,
  CodeIcon,
  FileIcon,
  FileImageIcon,
  FileTextIcon,
  FileTypeIcon,
  Table2Icon,
  TextIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";

const ICONS: Record<ArtifactKind, typeof FileIcon> = {
  markdown: FileTextIcon,
  html: CodeIcon,
  site: AppWindowIcon,
  image: FileImageIcon,
  pdf: FileTypeIcon,
  csv: Table2Icon,
  json: BracesIcon,
  text: TextIcon,
  binary: FileIcon,
};

export function ArtifactIcon(props: { readonly kind: ArtifactKind; readonly className?: string }) {
  const Icon = ICONS[props.kind];
  return <Icon aria-hidden className={cn("size-4 shrink-0", props.className)} />;
}
