import { createServer } from "node:http";
import { Layer } from "effect";
import { HttpRouter, type HttpServerError } from "effect/http";
import { NodeHttpServer } from "@effect/platform-node";
import type {
  LetterchuteConfigService,
  EnclosureStorage,
  FeedRepository,
  WebSubHub,
} from "@letterchute/core";
import { LetterchuteHttpRoutesLive } from "./Router.js";

export { LetterchuteHttpRoutesLive, makeLetterchuteHttpApp } from "./Router.js";

export const makeLetterchuteHttpServerLayer = (options: {
  readonly port: number;
  readonly host?: string | undefined;
}): Layer.Layer<
  never,
  HttpServerError.ServeError,
  LetterchuteConfigService | FeedRepository | EnclosureStorage | WebSubHub
> =>
  HttpRouter.serve(LetterchuteHttpRoutesLive).pipe(
    Layer.provide(
      NodeHttpServer.layer(createServer, {
        port: options.port,
        ...(options.host !== undefined ? { host: options.host } : {}),
      }),
    ),
  );
