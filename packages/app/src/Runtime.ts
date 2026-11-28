import {
  AtomizeConfigService,
  EmailIngestorLive,
  makeRetentionLoop,
  WebSubHubLive,
} from "@atomize/core";
import { makeAtomizeHttpServerLayer } from "@atomize/http";
import { makeSmtpServerLayer, SmtpServerService } from "@atomize/smtp";
import {
  makeLocalFsEnclosureStorageLayer,
  makeSqliteLayer,
} from "@atomize/sql-sqlite";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import type { AppConfig } from "./Config.js";

export const makeAtomizeServicesLayer = (appConfig: AppConfig) => {
  const configLayer = Layer.succeed(AtomizeConfigService, appConfig.atomize);
  const sqliteLayer = makeSqliteLayer(appConfig.sqlitePath);
  const storageLayer = makeLocalFsEnclosureStorageLayer(appConfig.dataDirectory);
  const httpClientLayer = FetchHttpClient.layer;

  const baseLayer = Layer.mergeAll(
    configLayer,
    sqliteLayer,
    storageLayer,
    httpClientLayer,
  );

  const webSubLayer = WebSubHubLive.pipe(Layer.provide(baseLayer));
  const ingestorLayer = EmailIngestorLive.pipe(
    Layer.provide(Layer.merge(baseLayer, webSubLayer)),
  );

  return Layer.mergeAll(baseLayer, webSubLayer, ingestorLayer);
};

export const makeRetentionFiberLayer = Layer.effectDiscard(
  Effect.forkScoped(makeRetentionLoop("1 hour")),
);

export const makeAtomizeAppLayer = (appConfig: AppConfig) => {
  const servicesLayer = makeAtomizeServicesLayer(appConfig);

  const httpLayer = makeAtomizeHttpServerLayer({
    host: appConfig.http.host,
    port: appConfig.http.port,
  });

  const smtpLayer = makeSmtpServerLayer({
    host: appConfig.smtp.host,
    port: appConfig.smtp.port,
    tls: appConfig.smtp.tls,
    maxMessageBytes: appConfig.atomize.maxEmailBytes,
  });

  const startupLogLayer = Layer.effectDiscard(
    Effect.gen(function* () {
      const smtp = yield* SmtpServerService;
      yield* Effect.logInfo("Atomize server started").pipe(
        Effect.annotateLogs({
          hostname: appConfig.atomize.hostname,
          baseUrl: appConfig.atomize.baseUrl,
          httpPort: appConfig.http.port,
          smtpPort: smtp.port,
          dataDirectory: appConfig.dataDirectory,
          environment: appConfig.atomize.environment,
        }),
      );
    }),
  );

  const appLayers = Layer.mergeAll(
    httpLayer,
    smtpLayer,
    makeRetentionFiberLayer,
  ).pipe(Layer.provideMerge(servicesLayer));

  return startupLogLayer.pipe(Layer.provideMerge(appLayers));
};
