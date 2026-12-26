import { RegistryContext } from "@effect/atom-react";
import {
  createAcknowledgedWrites,
  shownStatus,
  shownView,
} from "@t3tools/client-runtime/fork/acknowledged-writes";
import { refreshAndWait } from "@t3tools/client-runtime/fork/fork-settings";
import type { ForkSettingsPatch } from "@t3tools/contracts/fork/forkSettings";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import { useContext, useEffect, useState, useSyncExternalStore } from "react";

import { useEnvironmentQueryData } from "../../state/query";

export type { WriteStatus } from "@t3tools/client-runtime/fork/acknowledged-writes";

export function useAcknowledgedWrites<View>(
  ownerKey: string,
  atom: Atom.Atom<AsyncResult.AsyncResult<View, unknown>>,
  save: (patch: ForkSettingsPatch) => Promise<AtomCommandResult<View, unknown>>,
) {
  const queried = useEnvironmentQueryData(atom);
  const registry = useContext(RegistryContext);
  const [writes] = useState(() => createAcknowledgedWrites<View, ForkSettingsPatch>());
  const snapshot = useSyncExternalStore(writes.subscribe, writes.getSnapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the refresh retry loop when the owner's card unmounts
  useEffect(() => writes.dispose, [writes]);

  const write = (patch: ForkSettingsPatch) =>
    writes.write(
      {
        key: ownerKey,
        save,
        refreshAndWait: (timeoutMs) => refreshAndWait({ registry, atom, timeoutMs }),
      },
      patch,
    );

  return {
    data: shownView(snapshot, ownerKey, queried),
    status: shownStatus(snapshot, ownerKey),
    write,
  };
}
