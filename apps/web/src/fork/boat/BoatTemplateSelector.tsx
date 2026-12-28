/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { boatTemplateLabel, defaultBoatTemplate } from "@t3tools/client-runtime/fork/boat";
import type { BoatTemplate } from "@t3tools/contracts/fork/boat";
import { BoxIcon, TriangleAlertIcon } from "lucide-react";

import { ComposerControl } from "../../components/chat/ComposerControl";
import { useComposerMenuProps } from "../../components/chat/composerEventScope";
import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "../../components/chat/threadDetailsPanelStyles";
import { ComposerContextLabel } from "../../components/ComposerContextLabel";
import { Badge } from "../../components/ui/badge";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../../components/ui/menu";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { cn } from "../../lib/utils";
import { type BoatLaunchControl, useBoatPreflight } from "./boatLaunch";

/**
 * Which of the repo's `lim-boat` templates a new Boat thread's box starts from, with the repo's
 * recommended one already picked. Nothing to show for a repo without templates.
 */
export function BoatTemplateSelector(props: {
  readonly boat: BoatLaunchControl;
  readonly displayMode?: "toolbar" | "panel";
}) {
  const { boat, displayMode = "toolbar" } = props;
  const isPanel = displayMode === "panel";
  const iconClass = isPanel ? THREAD_DETAILS_PANEL_ICON_CLASS : "size-3 shrink-0";
  const floatingLayerProps = useComposerMenuProps();
  const { templates, refused } = useBoatPreflight(boat.projectRef);
  if (refused !== null) {
    return (
      <SharedTooltipTrigger
        render={
          <span
            role="alert"
            className="inline-flex h-7 min-w-0 items-center gap-1.5 px-1.75 text-warning-foreground sm:h-6"
            data-composer-context-control
          />
        }
        label={<span className="whitespace-pre-line">{refused}</span>}
      >
        <TriangleAlertIcon className={iconClass} aria-hidden />
        <ComposerContextLabel displayMode={displayMode}>Boat unavailable</ComposerContextLabel>
      </SharedTooltipTrigger>
    );
  }
  if (templates.length === 0) return null;
  const selectedId = boat.templateId ?? defaultBoatTemplate(templates)?.id;
  const selected = templates.find((template) => template.id === selectedId);
  const label = selected ? boatTemplateLabel(selected) : (selectedId ?? "Default template");
  return (
    <Menu>
      <MenuTrigger
        render={isPanel ? <ThreadDetailsControl part="select" /> : <ComposerControl size="xs" />}
        className={isPanel ? undefined : "min-w-0 flex-initial justify-start"}
        aria-label={`Boat template: ${label}`}
        data-composer-context-control
      >
        <BoxIcon className={iconClass} aria-hidden />
        <ComposerContextLabel displayMode={displayMode}>{label}</ComposerContextLabel>
      </MenuTrigger>
      <MenuPopup
        align="start"
        side={isPanel ? "bottom" : "top"}
        className="w-[min(22rem,calc(100vw-2rem))]"
        {...(isPanel ? {} : floatingLayerProps)}
      >
        <MenuGroup>
          <MenuGroupLabel>Boat template</MenuGroupLabel>
          <MenuRadioGroup
            value={selectedId ?? ""}
            onValueChange={(templateId: string) => boat.choose(templateId)}
          >
            {templates.map((template) => (
              <MenuRadioItem key={template.id} value={template.id} closeOnClick>
                <TemplateSummary template={template} />
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

function TemplateSummary({ template }: { readonly template: BoatTemplate }) {
  return (
    <span className="flex min-w-0 flex-col gap-0.5 py-0.5">
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 truncate">{boatTemplateLabel(template)}</span>
        {template.default === true ? (
          <Badge size="sm" variant="secondary">
            Default
          </Badge>
        ) : null}
        {template.prepared === true ? (
          <Badge size="sm" variant="success">
            Prepared
          </Badge>
        ) : null}
      </span>
      {template.description ? (
        <span className="text-xs whitespace-normal text-muted-foreground">
          {template.description}
        </span>
      ) : null}
      {template.size ? <BoatMachineSize size={template.size} className="mt-0.5" /> : null}
    </span>
  );
}

/** The VM's size is what the box costs, not what is on it, so it stands apart from the template. */
export function BoatMachineSize(props: { readonly size: string; readonly className?: string }) {
  return (
    <span className={cn("text-2xs text-muted-foreground/80 tabular-nums", props.className)}>
      Machine: {props.size}
    </span>
  );
}
