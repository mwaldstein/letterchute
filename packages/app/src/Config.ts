import fs from "node:fs/promises";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import {
  defaultLetterchuteConfig,
  type LetterchuteConfig,
  type RetentionPolicy,
} from "@letterchute/core";
import type { SmtpTlsConfig } from "@letterchute/smtp";
import { Config, ConfigProvider, Data, Effect, Option } from "effect";

export class AppSetupError extends Data.TaggedError("AppSetupError")<{
  readonly operation: "ensureDataDirectory" | "adoptLegacyKtnDatabase";
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface AppConfig {
  readonly letterchute: LetterchuteConfig;
  readonly http: {
    readonly host: string;
    readonly port: number;
  };
  readonly smtp: {
    readonly host: string;
    readonly port: number;
    readonly tls?: SmtpTlsConfig | undefined;
  };
  readonly dataDirectory: string;
  readonly sqlitePath: string;
  readonly statusFeedToken?: string | undefined;
}

const renamedConfig = <A>(key: string, config: (name: string) => Config.Config<A>) =>
  Config.option(config(`LETTERCHUTE_${key}`)).pipe(
    Config.flatMap((value) =>
      Option.isSome(value) ? Config.succeed(value.value) : config(`ATOMIZE_${key}`),
    ),
  );

const databasePaths = (directory: string) => ({
  current: path.join(directory, "letterchute.db"),
  previous: path.join(directory, "atomize.db"),
  ktn: path.join(directory, "kill-the-newsletter.db"),
});

export const loadAppConfig: Effect.Effect<AppConfig, Config.ConfigError> = Effect.gen(function* () {
  const hostname = yield* renamedConfig("HOSTNAME", Config.String).pipe(
    Config.withDefault("localhost"),
  );
  const environmentRaw = yield* renamedConfig("ENV", Config.String).pipe(
    Config.withDefault("development"),
  );
  const environment: "production" | "development" =
    environmentRaw === "production" ? "production" : "development";

  const httpHost = yield* renamedConfig("HTTP_HOST", Config.String).pipe(
    Config.withDefault("0.0.0.0"),
  );
  const httpPort = yield* renamedConfig("HTTP_PORT", Config.Number).pipe(Config.withDefault(3000));
  const smtpHost = yield* renamedConfig("SMTP_HOST", Config.String).pipe(
    Config.withDefault("0.0.0.0"),
  );
  const smtpPort = yield* renamedConfig("SMTP_PORT", Config.Number).pipe(
    Config.withDefault(environment === "production" ? 25 : 2525),
  );

  const baseUrlDefault =
    environment === "production" ? `https://${hostname}` : `http://${hostname}:${httpPort}`;
  const baseUrl = yield* renamedConfig("BASE_URL", Config.String).pipe(
    Config.withDefault(baseUrlDefault),
  );

  const dataDirectoryRaw = yield* renamedConfig("DATA_DIR", Config.String).pipe(
    Config.withDefault("./data"),
  );
  const dataDirectory = path.resolve(dataDirectoryRaw);

  const maxFeedBytes = yield* renamedConfig("MAX_FEED_BYTES", Config.Number).pipe(
    Config.withDefault(512 * 1024),
  );
  const maxEmailBytes = yield* renamedConfig("MAX_EMAIL_BYTES", Config.Number).pipe(
    Config.withDefault(512 * 1024),
  );
  const retentionModeRaw = yield* renamedConfig("RETENTION_MODE", Config.String).pipe(
    Config.withDefault("duration"),
  );
  const entryRetentionDays = yield* renamedConfig("RETENTION_DAYS", Config.Number).pipe(
    Config.withDefault(30),
  );
  const entryRetentionCount = yield* renamedConfig("RETENTION_COUNT", Config.Number).pipe(
    Config.withDefault(50),
  );

  const retentionMode = retentionModeRaw.trim().toLowerCase();
  const retentionPolicy: RetentionPolicy =
    retentionMode === "all"
      ? { _tag: "All" }
      : retentionMode === "quantity"
        ? {
            _tag: "Quantity",
            maxEntries: Math.max(1, Math.floor(entryRetentionCount)),
          }
        : {
            _tag: "Duration",
            days: Math.max(1, entryRetentionDays),
          };

  const tlsKeyPath = yield* renamedConfig("SMTP_TLS_KEY", Config.String).pipe(
    Config.withDefault(""),
  );
  const tlsCertPath = yield* renamedConfig("SMTP_TLS_CERT", Config.String).pipe(
    Config.withDefault(""),
  );

  const tls: SmtpTlsConfig | undefined =
    tlsKeyPath.trim() !== "" && tlsCertPath.trim() !== ""
      ? { keyPath: tlsKeyPath.trim(), certPath: tlsCertPath.trim() }
      : undefined;

  const letterchute = defaultLetterchuteConfig({
    hostname,
    baseUrl,
    environment,
    maxFeedBytes,
    maxEmailBytes,
    entryRetentionDays,
    retentionPolicy,
  });

  const statusFeedToken = yield* Config.option(Config.String("LETTERCHUTE_STATUS_FEED_TOKEN"));
  if (Option.isSome(statusFeedToken) && !/^[A-Za-z0-9_-]{32,128}$/.test(statusFeedToken.value)) {
    return yield* Effect.fail(
      new Config.ConfigError(
        new ConfigProvider.SourceError({
          message: "LETTERCHUTE_STATUS_FEED_TOKEN must have 32–128 URL-safe characters",
        }),
      ),
    );
  }

  const paths = databasePaths(dataDirectory);
  const sqlitePath = yield* Effect.promise(async () =>
    !(await fileExists(paths.current)) && (await fileExists(paths.previous))
      ? paths.previous
      : paths.current,
  );

  return {
    letterchute,
    http: { host: httpHost, port: httpPort },
    smtp: { host: smtpHost, port: smtpPort, tls },
    dataDirectory,
    sqlitePath,
    statusFeedToken: Option.getOrUndefined(statusFeedToken),
  };
});

export const ensureDataDirectory = (dataDirectory: string) =>
  Effect.tryPromise({
    try: () => fs.mkdir(dataDirectory, { recursive: true }),
    catch: (cause) =>
      new AppSetupError({
        operation: "ensureDataDirectory",
        message: `Failed to create data directory '${dataDirectory}': ${String(cause)}`,
        cause,
      }),
  });

const fileExists = async (filePath: string): Promise<boolean> => {
  try {
    await fs.access(filePath);
    return true;
  } catch (error) {
    if (isFileError(error, "ENOENT")) return false;
    throw error;
  }
};

const isFileError = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code;

export const adoptLegacyKtnDatabase = (dataDirectory: string) =>
  Effect.gen(function* () {
    const {
      current: letterchuteDbPath,
      previous,
      ktn: legacyDbPath,
    } = databasePaths(dataDirectory);

    const adopted = yield* Effect.tryPromise({
      try: async () => {
        if ((await fileExists(letterchuteDbPath)) || (await fileExists(previous))) {
          return false;
        }
        if (!(await fileExists(legacyDbPath))) {
          return false;
        }

        for (const suffix of ["-wal", "-shm"]) {
          if (await fileExists(`${letterchuteDbPath}${suffix}`)) {
            throw new Error(
              `Found a SQLite sidecar without its database: ${letterchuteDbPath}${suffix}`,
            );
          }
        }

        // SQLite's backup API includes committed WAL data in a consistent
        // snapshot. Publish the finished file without replacing any winner
        // if another process also began adoption.
        const staging = await fs.mkdtemp(path.join(dataDirectory, ".ktn-import-"));
        const snapshot = path.join(staging, "snapshot.db");
        try {
          const source = new DatabaseSync(legacyDbPath, { readOnly: true });
          try {
            await backup(source, snapshot);
          } finally {
            source.close();
          }

          try {
            await fs.link(snapshot, letterchuteDbPath);
          } catch (error) {
            if (isFileError(error, "EEXIST")) return false;
            throw error;
          }
          return true;
        } finally {
          await fs.rm(staging, { recursive: true, force: true });
        }
      },
      catch: (cause) =>
        new AppSetupError({
          operation: "adoptLegacyKtnDatabase",
          message: `Failed to adopt legacy Kill the Newsletter database in '${dataDirectory}': ${String(cause)}`,
          cause,
        }),
    });

    if (adopted) {
      yield* Effect.logInfo(
        "Created a Letterchute database snapshot from Kill the Newsletter",
      ).pipe(
        Effect.annotateLogs({
          from: legacyDbPath,
          to: letterchuteDbPath,
        }),
      );
    }

    return adopted;
  });
