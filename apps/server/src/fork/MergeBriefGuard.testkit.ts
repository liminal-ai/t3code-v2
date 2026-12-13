import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const makeFakeGh = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "fake-gh-" });
  const command = path.join(dir, "gh");
  yield* fileSystem.writeFileString(
    command,
    [
      "#!/bin/sh",
      'dir=$(dirname "$0")',
      'printf "%s\\n" "$@" > "$dir/args"',
      '[ -f "$dir/response" ] && cat "$dir/response"',
      '[ -f "$dir/stderr" ] && cat "$dir/stderr" >&2',
      'exit $(cat "$dir/exit" 2>/dev/null || echo 0)',
      "",
    ].join("\n"),
  );
  yield* fileSystem.chmod(command, 0o755);
  const answer = (input: {
    readonly response?: string;
    readonly stderr?: string;
    readonly exit?: number;
  }) =>
    Effect.gen(function* () {
      for (const [file, value] of [
        ["response", input.response],
        ["stderr", input.stderr],
        ["exit", input.exit === undefined ? undefined : String(input.exit)],
      ] as const) {
        const at = path.join(dir, file);
        if (value === undefined) yield* fileSystem.remove(at, { force: true });
        else yield* fileSystem.writeFileString(at, value);
      }
    });
  const briefs = (onDefault: boolean, onBase: boolean) =>
    answer({
      response: JSON.stringify({
        data: {
          repository: {
            onDefault: onDefault ? { __typename: "Blob" } : null,
            onBase: onBase ? { __typename: "Blob" } : null,
          },
        },
      }),
    });
  const args = Effect.gen(function* () {
    const at = path.join(dir, "args");
    if (!(yield* fileSystem.exists(at))) return null;
    const text = yield* fileSystem.readFileString(at);
    return text.split("\n").filter((line) => line !== "");
  });
  return { command, answer, briefs, args };
});
