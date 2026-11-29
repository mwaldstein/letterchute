import {
  LetterchuteConfigService,
  EmailIngestorLive,
  makeRetentionLoop,
  recordStatus,
  WebSubHubLive,
} from "@letterchute/core";
import { makeLetterchuteHttpServerLayer } from "@letterchute/http";
import { makeSmtpServerLayer, SmtpServerService } from "@letterchute/smtp";
import {
  makeLocalFsEnclosureStorageLayer,
  makeSqliteLayer,
  makeSqliteStatusFeedLayer,
} from "@letterchute/sql-sqlite";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import type { AppConfig } from "./Config.js";

export const makeLetterchuteServicesLayer = (appConfig: AppConfig) => {
  const configLayer = Layer.succeed(LetterchuteConfigService, appConfig.letterchute);
  const sqliteLayer = makeSqliteStatusFeedLayer(appConfig.statusFeedToken).pipe(
    Layer.provideMerge(makeSqliteLayer(appConfig.sqlitePath)),
  );
  const startedLayer = Layer.effectDiscard(recordStatus({ starts: 1 })).pipe(
    Layer.provideMerge(sqliteLayer),
  );
  const storageLayer = makeLocalFsEnclosureStorageLayer(appConfig.dataDirectory);
  const httpClientLayer = FetchHttpClient.layer;

  const baseLayer = Layer.mergeAll(
    configLayer,
    startedLayer,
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

export const makeLetterchuteAppLayer = (appConfig: AppConfig) => {
  const servicesLayer = makeLetterchuteServicesLayer(appConfig);

  const httpLayer = makeLetterchuteHttpServerLayer({
    host: appConfig.http.host,
    port: appConfig.http.port,
  });

  const smtpLayer = makeSmtpServerLayer({
    host: appConfig.smtp.host,
    port: appConfig.smtp.port,
    tls: appConfig.smtp.tls,
    maxMessageBytes: appConfig.letterchute.maxEmailBytes,
  });

  const startupLogLayer = Layer.effectDiscard(
    Effect.gen(function* () {
      const smtp = yield* SmtpServerService;
      yield* Effect.logInfo("Letterchute server started").pipe(
        Effect.annotateLogs({
          hostname: appConfig.letterchute.hostname,
          baseUrl: appConfig.letterchute.baseUrl,
          httpPort: appConfig.http.port,
          smtpPort: smtp.port,
          dataDirectory: appConfig.dataDirectory,
          environment: appConfig.letterchute.environment,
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
