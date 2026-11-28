import { createServer } from "node:http";
import { Layer } from "effect";
import { HttpRouter, type HttpServerError } from "effect/http";
import { NodeHttpServer } from "@effect/platform-node";
import type {
  AtomizeConfigService,
  EnclosureStorage,
  FeedRepository,
  WebSubHub,
} from "@atomize/core";
import { AtomizeHttpRoutesLive } from "./Router.js";

export { AtomizeHttpRoutesLive, makeAtomizeHttpApp } from "./Router.js";

export const makeAtomizeHttpServerLayer = (options: {
  readonly port: number;
  readonly host?: string | undefined;
}): Layer.Layer<
  never,
  HttpServerError.ServeError,
  AtomizeConfigService | FeedRepository | EnclosureStorage | WebSubHub
> =>
  HttpRouter.serve(AtomizeHttpRoutesLive).pipe(
    Layer.provide(
      NodeHttpServer.layer(createServer, {
        port: options.port,
        ...(options.host !== undefined ? { host: options.host } : {}),
      }),
    ),
  );
