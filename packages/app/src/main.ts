import { NodeRuntime } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import {
  adoptLegacyKtnDatabase,
  ensureDataDirectory,
  loadAppConfig,
} from "./Config.js";
import { makeAtomizeAppLayer } from "./Runtime.js";

const program = Effect.gen(function* () {
  const appConfig = yield* loadAppConfig;
  yield* ensureDataDirectory(appConfig.dataDirectory);
  yield* adoptLegacyKtnDatabase(appConfig.dataDirectory);
  yield* Layer.launch(makeAtomizeAppLayer(appConfig));
});

NodeRuntime.runMain(program);
