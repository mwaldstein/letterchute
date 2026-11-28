import fs from "node:fs/promises";
import path from "node:path";
import {
  defaultAtomizeConfig,
  type AtomizeConfig,
  type RetentionPolicy,
} from "@atomize/core";
import { Config, Effect } from "effect";

export interface AppConfig {
  readonly atomize: AtomizeConfig;
  readonly http: {
    readonly host: string;
    readonly port: number;
  };
  readonly smtp: {
    readonly host: string;
    readonly port: number;
    readonly tls?:
      | {
          readonly keyPath: string;
          readonly certPath: string;
        }
      | undefined;
  };
  readonly dataDirectory: string;
  readonly sqlitePath: string;
}

export const loadAppConfig: Effect.Effect<AppConfig, Config.ConfigError> =
  Effect.gen(function* () {
    const hostname = yield* Config.String("ATOMIZE_HOSTNAME").pipe(
      Config.withDefault("localhost"),
    );
    const environmentRaw = yield* Config.String("ATOMIZE_ENV").pipe(
      Config.withDefault("development"),
    );
    const environment: "production" | "development" =
      environmentRaw === "production" ? "production" : "development";

    const httpHost = yield* Config.String("ATOMIZE_HTTP_HOST").pipe(
      Config.withDefault("0.0.0.0"),
    );
    const httpPort = yield* Config.Number("ATOMIZE_HTTP_PORT").pipe(
      Config.withDefault(3000),
    );
    const smtpHost = yield* Config.String("ATOMIZE_SMTP_HOST").pipe(
      Config.withDefault("0.0.0.0"),
    );
    const smtpPort = yield* Config.Number("ATOMIZE_SMTP_PORT").pipe(
      Config.withDefault(environment === "production" ? 25 : 2525),
    );

    const baseUrlDefault =
      environment === "production"
        ? `https://${hostname}`
        : `http://${hostname}:${httpPort}`;
    const baseUrl = yield* Config.String("ATOMIZE_BASE_URL").pipe(
      Config.withDefault(baseUrlDefault),
    );

    const dataDirectoryRaw = yield* Config.String("ATOMIZE_DATA_DIR").pipe(
      Config.withDefault("./data"),
    );
    const dataDirectory = path.resolve(dataDirectoryRaw);

    const maxFeedBytes = yield* Config.Number("ATOMIZE_MAX_FEED_BYTES").pipe(
      Config.withDefault(512 * 1024),
    );
    const maxEmailBytes = yield* Config.Number("ATOMIZE_MAX_EMAIL_BYTES").pipe(
      Config.withDefault(512 * 1024),
    );
    const retentionModeRaw = yield* Config.String("ATOMIZE_RETENTION_MODE").pipe(
      Config.withDefault("duration"),
    );
    const entryRetentionDays = yield* Config.Number(
      "ATOMIZE_RETENTION_DAYS",
    ).pipe(Config.withDefault(30));
    const entryRetentionCount = yield* Config.Number(
      "ATOMIZE_RETENTION_COUNT",
    ).pipe(Config.withDefault(50));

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

    const tlsKeyPath = yield* Config.String("ATOMIZE_SMTP_TLS_KEY").pipe(
      Config.withDefault(""),
    );
    const tlsCertPath = yield* Config.String("ATOMIZE_SMTP_TLS_CERT").pipe(
      Config.withDefault(""),
    );

    const tls =
      tlsKeyPath.trim() !== "" && tlsCertPath.trim() !== ""
        ? { keyPath: tlsKeyPath.trim(), certPath: tlsCertPath.trim() }
        : undefined;

    const atomize = defaultAtomizeConfig({
      hostname,
      baseUrl,
      environment,
      maxFeedBytes,
      maxEmailBytes,
      entryRetentionDays,
      retentionPolicy,
    });

    return {
      atomize,
      http: { host: httpHost, port: httpPort },
      smtp: { host: smtpHost, port: smtpPort, tls },
      dataDirectory,
      sqlitePath: path.join(dataDirectory, "atomize.db"),
    };
  });

export const ensureDataDirectory = (dataDirectory: string) =>
  Effect.tryPromise({
    try: () => fs.mkdir(dataDirectory, { recursive: true }),
    catch: (cause) =>
      new Error(
        `Failed to create data directory '${dataDirectory}': ${String(cause)}`,
      ),
  });

const fileExists = async (filePath: string): Promise<boolean> => {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
};

export const adoptLegacyKtnDatabase = (dataDirectory: string) =>
  Effect.gen(function* () {
    const atomizeDbPath = path.join(dataDirectory, "atomize.db");
    const legacyDbPath = path.join(dataDirectory, "kill-the-newsletter.db");

    const adopted = yield* Effect.tryPromise({
      try: async () => {
        if (await fileExists(atomizeDbPath)) {
          return false;
        }
        if (!(await fileExists(legacyDbPath))) {
          return false;
        }

        await fs.rename(legacyDbPath, atomizeDbPath);
        for (const suffix of ["-wal", "-shm"]) {
          const legacySidecar = `${legacyDbPath}${suffix}`;
          if (await fileExists(legacySidecar)) {
            await fs.rename(legacySidecar, `${atomizeDbPath}${suffix}`);
          }
        }
        return true;
      },
      catch: (cause) =>
        new Error(
          `Failed to adopt legacy Kill the Newsletter database in '${dataDirectory}': ${String(cause)}`,
        ),
    });

    if (adopted) {
      yield* Effect.logInfo(
        "Adopted legacy Kill the Newsletter database file",
      ).pipe(
        Effect.annotateLogs({
          from: legacyDbPath,
          to: atomizeDbPath,
        }),
      );
    }

    return adopted;
  });
