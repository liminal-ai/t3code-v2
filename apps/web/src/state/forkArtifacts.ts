import { createForkArtifactsEnvironmentAtoms } from "@t3tools/client-runtime/fork/artifacts-state";

import { connectionAtomRuntime } from "../connection/runtime";
import { presentArtifact } from "../fork/artifacts/artifactsStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readPreparedConnection } from "./session";

export const forkArtifactsEnvironment = createForkArtifactsEnvironmentAtoms(
  connectionAtomRuntime,
  appAtomRegistry,
  {
    getConnection: readPreparedConnection,
    fetch: globalThis.fetch.bind(globalThis),
    onPresent: presentArtifact,
  },
);
