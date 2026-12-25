import * as NodeZlib from "node:zlib";

import { ArtifactError } from "@t3tools/contracts/fork/artifacts";
import * as Effect from "effect/Effect";
import * as Yauzl from "yauzl";

import { SITE_ENTRY, describeCause, normalizeArtifactRelativePath } from "./ArtifactPaths.ts";

export interface ZipEntry {
  readonly relativePath: string;
  readonly bytes: Uint8Array;
}

const ZIP_MAX_ENTRIES = 500;
const ZIP_MAX_TOTAL_BYTES = 50 * 1024 * 1024;

const DOS_DATE_1980_01_01 = (1 << 5) | 1;
const UTF8_FLAG = 0x0800;
const REGULAR_FILE_ATTRIBUTES = (0o100644 << 16) >>> 0;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

const byPath = (left: ZipEntry, right: ZipEntry) =>
  left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0;

/** A standard zip of `entries`, sorted by path with fixed timestamps, so equal input gives equal bytes. */
export const createZipBuffer = (entries: ReadonlyArray<ZipEntry>): Uint8Array => {
  const locals: Array<Buffer> = [];
  const centrals: Array<Buffer> = [];
  let offset = 0;
  for (const entry of entries.toSorted(byPath)) {
    const name = Buffer.from(entry.relativePath, "utf8");
    const deflated = NodeZlib.deflateRawSync(entry.bytes);
    const stored = deflated.length >= entry.bytes.length;
    const data = stored ? Buffer.from(entry.bytes) : deflated;
    const crc = NodeZlib.crc32(entry.bytes) >>> 0;
    const method = stored ? 0 : 8;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(DOS_DATE_1980_01_01, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(entry.bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(UTF8_FLAG, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(DOS_DATE_1980_01_01, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(entry.bytes.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(REGULAR_FILE_ATTRIBUTES, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + data.length;
  }
  const centralDirectory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, centralDirectory, end]));
};

const invalid = (message: string, cause?: unknown) =>
  new ArtifactError({
    code: "zip_invalid",
    message: cause === undefined ? message : `${message}: ${describeCause(cause)}`,
    ...(cause === undefined ? {} : { cause }),
  });

const unwrapSingleRoot = (entries: ReadonlyArray<ZipEntry>): ReadonlyArray<ZipEntry> => {
  const roots = new Set(entries.map((entry) => entry.relativePath.split("/")[0]));
  const [root] = roots;
  if (roots.size !== 1 || root === undefined) return entries;
  const prefix = `${root}/`;
  if (!entries.every((entry) => entry.relativePath.startsWith(prefix))) return entries;
  if (!entries.some((entry) => entry.relativePath === `${prefix}${SITE_ENTRY}`)) return entries;
  return entries.map((entry) => ({
    ...entry,
    relativePath: entry.relativePath.slice(prefix.length),
  }));
};

export const findPathClash = (entries: ReadonlyArray<ZipEntry>) => {
  const files = new Set<string>();
  for (const entry of entries) {
    if (files.has(entry.relativePath)) return entry.relativePath;
    files.add(entry.relativePath);
  }
  for (const entry of entries) {
    const segments = entry.relativePath.split("/");
    for (let depth = 1; depth < segments.length; depth += 1) {
      const folder = segments.slice(0, depth).join("/");
      if (files.has(folder)) return folder;
    }
  }
  return undefined;
};

/**
 * Reads every file out of a zip. Refuses unsafe names, reserved folders, symlinks, more than
 * `maxEntries` entries, and more than `maxTotalBytes` of output, counted as bytes inflate.
 */
export const extractZipEntries = Effect.fn("ArtifactZip.extractZipEntries")(function* (
  zipBytes: Uint8Array,
  options?: {
    readonly stripSingleRootDir?: boolean;
    readonly maxEntries?: number;
    readonly maxTotalBytes?: number;
  },
) {
  const maxEntries = options?.maxEntries ?? ZIP_MAX_ENTRIES;
  const maxTotalBytes = options?.maxTotalBytes ?? ZIP_MAX_TOTAL_BYTES;
  const entries = yield* Effect.callback<ReadonlyArray<ZipEntry>, ArtifactError>((resume) => {
    let settled = false;
    let archive: Yauzl.ZipFile | undefined;
    const finish = (outcome: Effect.Effect<ReadonlyArray<ZipEntry>, ArtifactError>) => {
      if (settled) return;
      settled = true;
      archive?.close();
      resume(outcome);
    };
    const fail = (error: ArtifactError) => finish(Effect.fail(error));
    Yauzl.fromBuffer(
      Buffer.from(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength),
      { lazyEntries: true, validateEntrySizes: true, strictFileNames: true, autoClose: false },
      (openError, zip) => {
        if (openError || !zip) {
          fail(invalid("The zip could not be opened", openError));
          return;
        }
        archive = zip;
        if (zip.entryCount > maxEntries) {
          fail(invalid(`The zip has ${zip.entryCount} entries; the limit is ${maxEntries}.`));
          return;
        }
        const collected: Array<ZipEntry> = [];
        let totalBytes = 0;
        zip.on("error", (cause: unknown) => fail(invalid("The zip could not be read", cause)));
        zip.on("end", () => finish(Effect.succeed(collected)));
        zip.on("entry", (entry: Yauzl.Entry) => {
          if (settled) return;
          if (((entry.externalFileAttributes >>> 16) & S_IFMT) === S_IFLNK) {
            fail(invalid(`The zip entry ${entry.fileName} is a symbolic link.`));
            return;
          }
          const isDirectory = entry.fileName.endsWith("/");
          const checked = normalizeArtifactRelativePath(
            isDirectory ? entry.fileName.slice(0, -1) : entry.fileName,
          );
          if (!checked.ok) {
            fail(invalid(`The zip entry ${entry.fileName} is unsafe. ${checked.reason}`));
            return;
          }
          if (isDirectory) {
            zip.readEntry();
            return;
          }
          zip.openReadStream(entry, (streamError, stream) => {
            if (streamError || !stream) {
              fail(invalid(`Could not read ${entry.fileName}`, streamError));
              return;
            }
            const chunks: Array<Buffer> = [];
            stream.on("data", (chunk: Buffer) => {
              totalBytes += chunk.length;
              if (totalBytes > maxTotalBytes) {
                stream.destroy();
                fail(invalid(`The zip expands past the ${maxTotalBytes}-byte limit.`));
                return;
              }
              chunks.push(chunk);
            });
            stream.on("error", (cause: unknown) =>
              fail(invalid(`Could not read ${entry.fileName}`, cause)),
            );
            stream.on("end", () => {
              if (settled) return;
              collected.push({ relativePath: checked.path, bytes: Buffer.concat(chunks) });
              zip.readEntry();
            });
          });
        });
        zip.readEntry();
      },
    );
    return Effect.sync(() => {
      settled = true;
      archive?.close();
    });
  });
  const clash = findPathClash(entries);
  if (clash !== undefined) return yield* invalid(`The zip holds ${clash} more than once.`);
  return options?.stripSingleRootDir === true ? unwrapSingleRoot(entries) : entries;
});
