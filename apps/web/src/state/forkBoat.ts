import { createForkBoatEnvironmentAtoms } from "@t3tools/client-runtime/fork/boat";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentThreadShells } from "./threads";

export const forkBoat = createForkBoatEnvironmentAtoms(connectionAtomRuntime, {
  threadShellAtom: environmentThreadShells.threadShellAtom,
});
