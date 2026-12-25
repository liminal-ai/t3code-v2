import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { PullRequestForgeError } from "../mcp/toolkits/pullRequests/tools.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import type { ResolvedTarget } from "../pullRequest/pullRequestTarget.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

const MERGE_BRIEF = ".agents/merge-brief.md";
const MERGE_GATE = "~/.agents/skills/poteto-mode/scripts/merge-gate/merge-gate";

export const GhCommand = Context.Reference<string>("t3/fork/MergeBriefGuard/GhCommand", {
  defaultValue: () => "gh",
});

export type Governance =
  | { readonly _tag: "Governed"; readonly on: ReadonlyArray<string> }
  | { readonly _tag: "Ungoverned" }
  | { readonly _tag: "Unknown"; readonly reason: string };

const GOVERNANCE_QUERY = `query($owner: String!, $name: String!, $base: String!) {
  repository(owner: $owner, name: $name) {
    onDefault: object(expression: "HEAD:${MERGE_BRIEF}") { __typename }
    onBase: object(expression: $base) { __typename }
  }
}`;

const BriefObject = Schema.NullOr(Schema.Struct({ __typename: Schema.String }));
const decodeGovernanceResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      data: Schema.NullOr(
        Schema.Struct({
          repository: Schema.NullOr(Schema.Struct({ onDefault: BriefObject, onBase: BriefObject })),
        }),
      ),
      errors: Schema.optional(
        Schema.Array(Schema.Struct({ message: Schema.optional(Schema.String) })),
      ),
    }),
  ),
);

export const readGovernance = Effect.fn("MergeBriefGuard.readGovernance")(function* (
  runner: ProcessRunner.ProcessRunner["Service"],
  input: { readonly host: string; readonly repository: string; readonly baseBranch: string },
) {
  const parts = input.repository.split("/");
  const [owner, name] = parts;
  if (
    parts.length !== 2 ||
    owner === undefined ||
    owner === "" ||
    name === undefined ||
    name === ""
  ) {
    return {
      _tag: "Unknown",
      reason: `${input.repository} is not an owner/name repository.`,
    } as const;
  }
  const command = yield* GhCommand;
  const result = yield* runner
    .run({
      command,
      args: [
        "api",
        "graphql",
        "--hostname",
        input.host,
        "-f",
        `query=${GOVERNANCE_QUERY}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-f",
        `base=refs/heads/${input.baseBranch}:${MERGE_BRIEF}`,
      ],
      timeout: "20 seconds",
    })
    .pipe(Effect.result);
  if (result._tag === "Failure") {
    return { _tag: "Unknown", reason: result.failure.message } as const;
  }
  const { code, stdout, stderr } = result.success;
  const response = code === 0 ? Option.getOrUndefined(decodeGovernanceResponse(stdout)) : undefined;
  const errors = response?.errors ?? [];
  const repository = errors.length === 0 ? (response?.data?.repository ?? null) : null;
  if (repository === null) {
    const said = errors[0]?.message ?? stderr.trim().split("\n")[0];
    return {
      _tag: "Unknown",
      reason: said === undefined || said === "" ? `gh exited ${code ?? "without a code"}.` : said,
    } as const;
  }
  const on = [
    ...(repository.onDefault === null ? [] : ["its default branch"]),
    ...(repository.onBase === null ? [] : [`the PR's base branch ${input.baseBranch}`]),
  ];
  return on.length === 0 ? ({ _tag: "Ungoverned" } as const) : ({ _tag: "Governed", on } as const);
});

export const refusal = (
  target: { readonly repository: string; readonly number: number },
  governance: Exclude<Governance, { readonly _tag: "Ungoverned" }>,
) => {
  const why =
    governance._tag === "Governed"
      ? `${target.repository} is governed by ${MERGE_BRIEF} on ${governance.on.join(" and ")}`
      : `T3 Code could not confirm that ${target.repository} has no ${MERGE_BRIEF} (${governance.reason})`;
  return new PullRequestForgeError({
    detail: `pull_request_merge is blocked on repositories governed by ${MERGE_BRIEF}, and ${why}. Nothing was merged. Merge through the merge gate instead: ${MERGE_GATE} --repo ${target.repository} --pr ${target.number}. It prints the repository's merge brief first. Only the operator can waive its review, in the operator's own words, with --operator-waiver "<their words>".`,
  });
};

const mergeGateCovers = (target: ResolvedTarget) =>
  sourceControlDefinitions.parseChangeRequestUrl(target.url)?.definition.kind === "github";

export const makeMergeRefuser = Effect.gen(function* () {
  const runner = yield* ProcessRunner.make();
  const pullRequests = yield* PullRequestService.PullRequestService;
  return Effect.fn("MergeBriefGuard.refuseGovernedMerge")(function* (
    target: ResolvedTarget,
    ref: PullRequestRef,
  ) {
    if (!mergeGateCovers(target)) return;
    const summary = yield* pullRequests.summary(ref, { bypassCache: true }).pipe(Effect.result);
    const governance: Governance =
      summary._tag === "Failure"
        ? {
            _tag: "Unknown",
            reason: `reading the PR's base branch failed: ${summary.failure.message}`,
          }
        : yield* readGovernance(runner, {
            host: target.host,
            repository: target.repository,
            baseBranch: summary.success.baseBranch,
          });
    if (governance._tag !== "Ungoverned") return yield* refusal(target, governance);
  });
});
