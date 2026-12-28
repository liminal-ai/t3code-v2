/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { SailboatIcon } from "lucide-react";

import { MenuRadioItem } from "../../components/ui/menu";
import { SelectItem } from "../../components/ui/select";
import { BOAT_LABEL, type BoatLaunchControl, useBoatPreflight } from "./boatLaunch";

/** The menu value beside `local` and `worktree`. */
export const BOAT_WORKSPACE_VALUE = "boat";

/** Mounted with the open menu, so only a user who opens it has lim-boat asked. */
function useBoatOption(boat: BoatLaunchControl) {
  const { refused, checking } = useBoatPreflight(boat.projectRef);
  return {
    disabled: refused !== null,
    content: (
      <span className="flex min-w-0 items-start gap-1.5">
        <SailboatIcon className="mt-1 size-3" />
        <span className="flex min-w-0 max-w-64 flex-col">
          <span>{BOAT_LABEL}</span>
          <span className="text-xs whitespace-normal text-muted-foreground">
            {refused ?? (checking ? "Checking this project…" : "New worktree, commands on a VM")}
          </span>
        </span>
      </span>
    ),
  };
}

export function BoatMenuRadioItem({ boat }: { readonly boat: BoatLaunchControl }) {
  const { disabled, content } = useBoatOption(boat);
  return (
    <MenuRadioItem value={BOAT_WORKSPACE_VALUE} disabled={disabled} closeOnClick>
      {content}
    </MenuRadioItem>
  );
}

export function BoatSelectItem({ boat }: { readonly boat: BoatLaunchControl }) {
  const { disabled, content } = useBoatOption(boat);
  return (
    <SelectItem value={BOAT_WORKSPACE_VALUE} disabled={disabled}>
      {content}
    </SelectItem>
  );
}
