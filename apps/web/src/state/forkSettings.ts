import { createForkSettingsEnvironmentAtoms } from "@t3tools/client-runtime/fork/fork-settings";

import { connectionAtomRuntime } from "../connection/runtime";
import { serverEnvironment } from "./server";
import { environmentThreadShells, threadEnvironment } from "./threads";

export const forkSettings = createForkSettingsEnvironmentAtoms(connectionAtomRuntime, {
  threadShellAtom: environmentThreadShells.threadShellAtom,
  pendingThreadIdsAtom: threadEnvironment.pendingThreadIdsAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});
