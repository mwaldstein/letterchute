import fs from "node:fs/promises";
import path from "node:path";
import {
  EnclosureStorage,
  type EnclosureStorageShape,
  StorageError,
} from "@letterchute/core";
import { Effect, Layer, Option } from "effect";

const isValidPathSegment = (segment: string): boolean => {
  if (segment.length === 0) return false;
  if (segment === "." || segment === "..") return false;
  if (
    segment.includes("/") ||
    segment.includes("\\") ||
    segment.includes("\0")
  ) {
    return false;
  }
  return true;
};

const resolveSafePath = (
  baseDir: string,
  operation: string,
  ...segments: ReadonlyArray<string>
): Effect.Effect<string, StorageError> => {
  for (const segment of segments) {
    if (!isValidPathSegment(segment)) {
      return Effect.fail(
        new StorageError({
          operation,
          cause: new Error(`Invalid path segment: ${JSON.stringify(segment)}`),
        }),
      );
    }
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, ...segments);
  const relative = path.relative(resolvedBase, resolvedTarget);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return Effect.fail(
      new StorageError({
        operation,
        cause: new Error("Resolved path escapes storage directory"),
      }),
    );
  }
  return Effect.succeed(resolvedTarget);
};

const isEnoent = (err: unknown): boolean =>
  typeof err === "object" &&
  err !== null &&
  "code" in err &&
  (err as { readonly code?: unknown }).code === "ENOENT";

export const makeLocalFsEnclosureStorageLayer = (
  dataDirectory: string,
): Layer.Layer<EnclosureStorage> => {
  const filesRoot = path.resolve(dataDirectory, "files");

  const service: EnclosureStorageShape = {
    put: (publicId, filename, content) =>
      Effect.gen(function* () {
        const dirPath = yield* resolveSafePath(filesRoot, "put", publicId);
        const filePath = yield* resolveSafePath(
          filesRoot,
          "put",
          publicId,
          filename,
        );
        yield* Effect.tryPromise({
          try: async () => {
            await fs.mkdir(dirPath, { recursive: true });
            await fs.writeFile(filePath, content);
          },
          catch: (cause) => new StorageError({ operation: "put", cause }),
        });
      }),

    get: (publicId, filename) =>
      Effect.gen(function* () {
        const filePath = yield* resolveSafePath(
          filesRoot,
          "get",
          publicId,
          filename,
        );
        return yield* Effect.tryPromise({
          try: async (): Promise<Option.Option<Uint8Array>> => {
            try {
              const buffer = await fs.readFile(filePath);
              return Option.some(new Uint8Array(buffer));
            } catch (err) {
              if (isEnoent(err)) {
                return Option.none();
              }
              throw err;
            }
          },
          catch: (cause) => new StorageError({ operation: "get", cause }),
        });
      }),

    remove: (publicId) =>
      Effect.gen(function* () {
        const dirPath = yield* resolveSafePath(filesRoot, "remove", publicId);
        yield* Effect.tryPromise({
          try: () => fs.rm(dirPath, { recursive: true, force: true }),
          catch: (cause) => new StorageError({ operation: "remove", cause }),
        });
      }),
  };

  return Layer.succeed(EnclosureStorage, service);
};
