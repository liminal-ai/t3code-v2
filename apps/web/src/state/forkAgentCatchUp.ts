import { createAgentCatchUpEnvironmentAtoms } from "@t3tools/client-runtime/fork/agent-catch-up";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "./server";

export const forkAgentCatchUp = createAgentCatchUpEnvironmentAtoms(
  connectionAtomRuntime,
  appAtomRegistry,
  { serverConfigValueAtom: serverEnvironment.configValueAtom },
);
