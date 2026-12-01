import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import { createSecureContext } from "node:tls";
import {
  LetterchuteConfigService,
  EmailIngestor,
  EmailParseError,
  EmailRejectedError,
  StorageError,
  type Feed,
  recordStatus,
  type StatusCounts,
  StatusFeed,
} from "@letterchute/core";
import {
  Cause,
  Context,
  Data,
  DateTime,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Predicate,
  Queue,
  Ref,
  Schedule,
} from "effect";
import {
  SMTPServer,
  type SMTPServerAddress,
  type SMTPServerDataStream,
  type SMTPServerOptions,
  type SMTPServerSession,
} from "smtp-server";
import {
  classifySmtpError,
  isTlsCertificateHealthy,
  makeSmtpConnectionGuard,
  parseTlsCertificateValidity,
  type SmtpGuardConfig,
  type SmtpServerErrorLike,
  type TlsCertificateValidity,
} from "./SmtpGuard.js";

export interface SmtpTlsConfig {
  readonly keyPath: string;
  readonly certPath: string;
}

export interface SmtpServerConfig {
  readonly host?: string | undefined;
  readonly port: number;
  readonly tls?: SmtpTlsConfig | undefined;
  readonly tlsReloadInterval?: Duration.Input | undefined;
  readonly maxMessageBytes?: number | undefined;
  readonly guard?: SmtpGuardConfig | undefined;
}

export class SmtpServerError extends Data.TaggedError("SmtpServerError")<{
  readonly operation: "loadTls" | "listen" | "readData";
  readonly message: string;
  readonly cause?: unknown;
}> {}

interface LoadedTlsMaterial {
  readonly key: Buffer;
  readonly cert: Buffer;
  readonly validity: Option.Option<TlsCertificateValidity>;
}

const readFileBuffer = (filePath: string): Effect.Effect<Buffer, SmtpServerError> =>
  Effect.callback((resume) => {
    fs.readFile(filePath, (err, data) => {
      if (err) {
        resume(
          Effect.fail(
            new SmtpServerError({
              operation: "loadTls",
              message: `Failed reading TLS file '${filePath}': ${err.message}`,
              cause: err,
            }),
          ),
        );
        return;
      }
      resume(Effect.succeed(data));
    });
  });

const loadTlsMaterial = Effect.fnUntraced(function* (
  tlsConfig: SmtpTlsConfig,
): Effect.fn.Return<LoadedTlsMaterial, SmtpServerError> {
  const [key, cert] = yield* Effect.all(
    [readFileBuffer(tlsConfig.keyPath), readFileBuffer(tlsConfig.certPath)],
    { concurrency: "unbounded" },
  );
  const validity = yield* Effect.try({
    try: () => {
      createSecureContext({ key, cert });
      const x509 = new X509Certificate(cert);
      return parseTlsCertificateValidity(x509.validFrom, x509.validTo);
    },
    catch: (cause) =>
      new SmtpServerError({
        operation: "loadTls",
        message: `Failed to load SMTP TLS certificates: ${String(cause)}`,
        cause,
      }),
  });
  return { key, cert, validity };
});

export interface SmtpServerHandle {
  readonly port: number;
  readonly host: string;
}

export class SmtpServerService extends Context.Service<SmtpServerService, SmtpServerHandle>()(
  "@letterchute/smtp/SmtpServerService",
) {}

interface SmtpResponseError extends Error {
  responseCode?: number;
}

const makeSmtpError = (message: string, responseCode: number): SmtpResponseError => {
  const err: SmtpResponseError = new Error(message);
  err.responseCode = responseCode;
  return err;
};

const toSmtpError = (cause: Cause.Cause<unknown>): SmtpResponseError => {
  const squashed = Cause.squash(cause);
  if (squashed instanceof EmailRejectedError) {
    return makeSmtpError(squashed.reason, squashed.code ?? 550);
  }
  if (squashed instanceof EmailParseError) {
    return makeSmtpError(squashed.message, 550);
  }
  if (squashed instanceof StorageError) {
    return makeSmtpError("Temporary storage error", 451);
  }
  return makeSmtpError("Internal server error", 451);
};

const readDataStream = (
  stream: SMTPServerDataStream,
  maxMessageBytes: number,
): Effect.Effect<{ readonly buffer: Buffer; readonly sizeExceeded: boolean }, SmtpServerError> =>
  Effect.callback((resume) => {
    const chunks: Array<Buffer> = [];
    let totalBytes = 0;
    let exceeded = false;

    const cleanup = () => {
      stream.off("data", onData);
      stream.off("error", onError);
      stream.off("end", onEnd);
    };

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.byteLength;
      if (totalBytes > maxMessageBytes) {
        exceeded = true;
      } else {
        chunks.push(buf);
      }
    };

    const onError = (err: Error) => {
      cleanup();
      resume(
        Effect.fail(
          new SmtpServerError({
            operation: "readData",
            message: err.message,
            cause: err,
          }),
        ),
      );
    };

    const onEnd = () => {
      cleanup();
      resume(
        Effect.succeed({
          buffer: exceeded ? Buffer.alloc(0) : Buffer.concat(chunks),
          sizeExceeded: exceeded || Boolean(stream.sizeExceeded),
        }),
      );
    };

    stream.on("data", onData);
    stream.on("error", onError);
    stream.on("end", onEnd);

    return Effect.sync(cleanup);
  });

const listenSmtpServer = (
  options: SMTPServerOptions,
  port: number,
  host: string,
): Effect.Effect<SMTPServer, SmtpServerError> =>
  Effect.callback((resume) => {
    const server = new SMTPServer(options);
    const onStartupError = (err: Error) => {
      resume(
        Effect.fail(
          new SmtpServerError({
            operation: "listen",
            message: `Failed to start SMTP server: ${err.message}`,
            cause: err,
          }),
        ),
      );
    };
    server.once("error", onStartupError);
    server.listen(port, host, () => {
      server.off("error", onStartupError);
      resume(Effect.succeed(server));
    });
    return Effect.sync(() => {
      server.off("error", onStartupError);
      server.close();
    });
  });

type SmtpEvent =
  | {
      readonly _tag: "Connect";
      readonly session: SMTPServerSession;
      readonly callback: (err?: Error | null) => void;
    }
  | {
      readonly _tag: "MailFrom";
      readonly address: SMTPServerAddress;
      readonly session: SMTPServerSession;
      readonly callback: (err?: Error | null) => void;
    }
  | {
      readonly _tag: "RcptTo";
      readonly address: SMTPServerAddress;
      readonly session: SMTPServerSession;
      readonly callback: (err?: Error | null) => void;
    }
  | {
      readonly _tag: "Data";
      readonly stream: SMTPServerDataStream;
      readonly session: SMTPServerSession;
      readonly callback: (err?: Error | null, message?: string) => void;
    }
  | {
      readonly _tag: "Close";
      readonly session: SMTPServerSession;
    }
  | {
      readonly _tag: "ServerError";
      readonly error: SmtpServerErrorLike;
    }
  | {
      readonly _tag: "StatusReply";
      readonly counts: StatusCounts;
    };

export const makeSmtpServerLayer = (
  smtpConfig: SmtpServerConfig,
): Layer.Layer<
  SmtpServerService,
  StorageError | EmailRejectedError | SmtpServerError,
  LetterchuteConfigService | EmailIngestor
> =>
  Layer.effect(
    SmtpServerService,
    Effect.gen(function* () {
      const config = yield* LetterchuteConfigService;
      const emailIngestor = yield* EmailIngestor;
      const serverScope = yield* Effect.scope;
      const statusFeed = yield* Effect.serviceOption(StatusFeed);

      const lastExpiryObservationRef = yield* Ref.make<Option.Option<string>>(Option.none());
      const checkCertificateExpiry = Effect.fnUntraced(function* (
        validity: Option.Option<TlsCertificateValidity>,
      ) {
        if (Option.isNone(statusFeed) || Option.isNone(validity)) return;
        const now = yield* DateTime.now;
        const warningCutoff = DateTime.subtractDuration(validity.value.validTo, Duration.days(14));
        if (DateTime.isLessThan(now, warningCutoff)) return;
        const day = DateTime.formatIsoDateUtc(now);
        const metric = DateTime.isLessThanOrEqualTo(validity.value.validTo, now)
          ? "tlsExpired"
          : "tlsExpiring";
        const observation = `${day}:${metric}`;
        const shouldRecord = yield* Ref.modify(lastExpiryObservationRef, (previous) =>
          Option.isSome(previous) && previous.value === observation
            ? [false, previous]
            : [true, Option.some(observation)],
        );
        if (shouldRecord) {
          yield* recordStatus({ [metric]: 1 });
        }
      });

      const host = smtpConfig.host ?? "0.0.0.0";
      const maxMessageBytes = smtpConfig.maxMessageBytes ?? config.maxEmailBytes;

      const initialTls = smtpConfig.tls
        ? Option.some(
            yield* loadTlsMaterial(smtpConfig.tls).pipe(
              Effect.tapError(() => recordStatus({ tlsCertificate: 1 })),
            ),
          )
        : Option.none<LoadedTlsMaterial>();

      const currentTlsRef = yield* Ref.make(initialTls);
      const sessionRecipientsRef = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<Feed>>>(
        new Map(),
      );

      const tlsOptions: Pick<SMTPServerOptions, "key" | "cert"> = Option.isSome(initialTls)
        ? { key: initialTls.value.key, cert: initialTls.value.cert }
        : {};

      const guard = yield* makeSmtpConnectionGuard(smtpConfig.guard);
      const isCurrentTlsHealthy = Effect.gen(function* () {
        if (smtpConfig.tls === undefined) return true;
        const currentTls = yield* Ref.get(currentTlsRef);
        const now = yield* DateTime.now;
        return isTlsCertificateHealthy(
          Option.flatMap(currentTls, (material) => material.validity),
          now,
          guard.config.certExpirySafetyMargin,
        );
      });

      const clearSessionRecipients = Effect.fnUntraced(function* (sessionId: string) {
        yield* Ref.update(sessionRecipientsRef, (current) => {
          if (!current.has(sessionId)) return current;
          const next = new Map(current);
          next.delete(sessionId);
          return next;
        });
      });

      const handleMailFrom = Effect.fnUntraced(function* (
        address: SMTPServerAddress,
        session: SMTPServerSession,
        callback: (err?: Error | null) => void,
      ) {
        yield* Ref.update(sessionRecipientsRef, (current) => {
          const next = new Map(current);
          next.set(session.id, []);
          return next;
        });
        const exit = yield* Effect.exit(emailIngestor.validateSender(address.address));
        yield* Effect.sync(() => {
          if (Exit.isFailure(exit)) {
            callback(toSmtpError(exit.cause));
            return;
          }
          callback();
        });
      });

      const handleRcptTo = Effect.fnUntraced(function* (
        address: SMTPServerAddress,
        session: SMTPServerSession,
        callback: (err?: Error | null) => void,
      ) {
        const exit = yield* Effect.exit(emailIngestor.resolveRecipient(address.address));
        if (Exit.isFailure(exit)) {
          const error = toSmtpError(exit.cause);
          if (error.responseCode === 451) {
            yield* recordStatus({ smtpDelivery: 1 });
          }
          yield* Effect.sync(() => callback(error));
          return;
        }
        yield* Ref.update(sessionRecipientsRef, (current) => {
          const next = new Map(current);
          const list = current.get(session.id) ?? [];
          next.set(session.id, [...list, exit.value]);
          return next;
        });
        yield* Effect.sync(() => callback());
      });

      const handleData = Effect.fnUntraced(function* (
        stream: SMTPServerDataStream,
        session: SMTPServerSession,
        callback: (err?: Error | null, message?: string) => void,
      ) {
        yield* Effect.gen(function* () {
          const readExit = yield* Effect.exit(readDataStream(stream, maxMessageBytes));
          if (Exit.isFailure(readExit)) {
            yield* recordStatus({ smtpDelivery: 1 });
            const squashed = Cause.squash(readExit.cause);
            yield* Effect.sync(() =>
              callback(
                Predicate.isError(squashed)
                  ? squashed
                  : makeSmtpError("Failed reading email data", 451),
              ),
            );
            return;
          }

          const { buffer, sizeExceeded } = readExit.value;
          if (sizeExceeded) {
            yield* Effect.sync(() =>
              callback(
                makeSmtpError(`Message size exceeds maximum of ${maxMessageBytes} bytes`, 552),
              ),
            );
            return;
          }

          const from = session.envelope.mailFrom ? session.envelope.mailFrom.address : "";
          const recipients = (yield* Ref.get(sessionRecipientsRef)).get(session.id) ?? [];

          const ingestExit = yield* Effect.exit(
            emailIngestor.ingestRawEmail({
              from,
              recipients,
              raw: buffer,
            }),
          );

          if (Exit.isFailure(ingestExit)) {
            const error = toSmtpError(ingestExit.cause);
            if (error.responseCode === 451) {
              yield* recordStatus({ smtpDelivery: 1 });
            }
            yield* Effect.sync(() => callback(error));
            return;
          }

          yield* recordStatus({
            messages: 1,
            deliveries: ingestExit.value.length,
            enclosures: ingestExit.value[0]?.entry.enclosures.length ?? 0,
          });
          yield* Effect.sync(() => callback());
        }).pipe(
          Effect.ensuring(
            clearSessionRecipients(session.id).pipe(
              Effect.andThen(Effect.sync(() => stream.resume())),
            ),
          ),
        );
      });

      const handleEvent = Effect.fnUntraced(function* (event: SmtpEvent) {
        switch (event._tag) {
          case "Connect": {
            const healthy = yield* isCurrentTlsHealthy;
            const decision = yield* guard.tryConnect(
              event.session.id,
              event.session.remoteAddress,
              healthy,
            );
            if (!decision.allowed) {
              yield* Effect.sync(() =>
                event.callback(
                  makeSmtpError(
                    decision.reason === "too-many-connections"
                      ? "Too many concurrent connections, try again later"
                      : "Temporarily rate limited, try again later",
                    421,
                  ),
                ),
              );
              yield* Effect.forkIn(
                recordStatus({ smtpThrottled: 1 }).pipe(
                  Effect.andThen(
                    Effect.logInfo("Throttled SMTP connection").pipe(
                      Effect.annotateLogs({
                        ...(event.session.remoteAddress
                          ? { remoteAddress: event.session.remoteAddress }
                          : {}),
                        reason: decision.reason,
                        ...(decision.retryAfter !== undefined
                          ? { retryAfter: Duration.format(decision.retryAfter) }
                          : {}),
                      }),
                    ),
                  ),
                ),
                serverScope,
              );
              return;
            }
            yield* Effect.sync(() => event.callback());
            return;
          }

          case "Close": {
            yield* clearSessionRecipients(event.session.id);
            yield* guard.releaseConnection(event.session.id);
            return;
          }

          case "ServerError": {
            const classified = classifySmtpError(event.error);
            const annotations = {
              ...(classified.remoteAddress ? { remoteAddress: classified.remoteAddress } : {}),
              ...(classified.code ? { code: classified.code } : {}),
              error: classified.detail,
            };

            if (classified.category === "tls-client-incompatible") {
              const healthy = yield* isCurrentTlsHealthy;
              const probeResult = yield* guard.recordIncompatibleTlsHandshake(
                classified.remoteAddress,
                healthy,
              );
              yield* Effect.forkIn(
                Effect.gen(function* () {
                  yield* recordStatus({ tlsClientIncompatible: 1 });
                  yield* Effect.logInfo("Rejected incompatible SMTP TLS client handshake").pipe(
                    Effect.annotateLogs(annotations),
                  );
                  if (probeResult.newlyThrottled) {
                    yield* Effect.logInfo(
                      "Temporarily throttling SMTP client after repeated incompatible TLS handshakes",
                    ).pipe(
                      Effect.annotateLogs({
                        ...(classified.remoteAddress
                          ? { remoteAddress: classified.remoteAddress }
                          : {}),
                        failuresInWindow: probeResult.failuresInWindow,
                        cooldown: Duration.format(probeResult.cooldown),
                      }),
                    );
                  }
                }),
                serverScope,
              );
              return;
            }

            if (classified.category === "tls-handshake") {
              yield* Effect.forkIn(
                recordStatus({ tlsHandshake: 1 }).pipe(
                  Effect.andThen(
                    Effect.logError("SMTP TLS handshake error").pipe(
                      Effect.annotateLogs(annotations),
                    ),
                  ),
                ),
                serverScope,
              );
              return;
            }

            yield* Effect.forkIn(
              recordStatus({ smtpServer: 1 }).pipe(
                Effect.andThen(
                  Effect.logError("SMTP server error").pipe(Effect.annotateLogs(annotations)),
                ),
              ),
              serverScope,
            );
            return;
          }

          case "StatusReply": {
            yield* Effect.forkIn(recordStatus(event.counts), serverScope);
            return;
          }

          case "MailFrom": {
            yield* Effect.forkIn(
              handleMailFrom(event.address, event.session, event.callback),
              serverScope,
            );
            return;
          }

          case "RcptTo": {
            yield* Effect.forkIn(
              handleRcptTo(event.address, event.session, event.callback),
              serverScope,
            );
            return;
          }

          case "Data": {
            yield* Effect.forkIn(
              handleData(event.stream, event.session, event.callback),
              serverScope,
            );
            return;
          }
        }
      });

      // Acquire queue and start the dispatcher before listening so LIFO scope
      // teardown closes the SMTP socket first while in-flight events finish.
      const events = yield* Effect.acquireRelease(Queue.unbounded<SmtpEvent>(), (queue) =>
        Queue.shutdown(queue),
      );

      yield* Effect.forkScoped(
        Effect.forever(Queue.take(events).pipe(Effect.flatMap(handleEvent))),
      );

      const options: SMTPServerOptions = {
        name: config.hostname,
        size: maxMessageBytes,
        disabledCommands: smtpConfig.tls ? ["AUTH"] : ["AUTH", "STARTTLS"],
        ...tlsOptions,
        ...(Option.isSome(statusFeed)
          ? {
              logger: {
                // Count numeric replies only, including library-level SIZE and syntax rejections.
                debug: (data: { tnx?: string }, message: string, payload: unknown) => {
                  if (data.tnx !== "send" || message !== "S:" || !Predicate.isString(payload))
                    return;
                  if (/^5[0-9]{2} /.test(payload)) {
                    Queue.offerUnsafe(events, { _tag: "StatusReply", counts: { rejected: 1 } });
                  }
                  if (/^4[0-9]{2} /.test(payload)) {
                    Queue.offerUnsafe(events, { _tag: "StatusReply", counts: { deferred: 1 } });
                  }
                },
              },
            }
          : {}),
        onConnect(session, callback) {
          Queue.offerUnsafe(events, { _tag: "Connect", session, callback });
        },
        onMailFrom(address, session, callback) {
          Queue.offerUnsafe(events, { _tag: "MailFrom", address, session, callback });
        },
        onRcptTo(address, session, callback) {
          Queue.offerUnsafe(events, { _tag: "RcptTo", address, session, callback });
        },
        onData(stream, session, callback) {
          Queue.offerUnsafe(events, { _tag: "Data", stream, session, callback });
        },
        onClose(session, callback) {
          Queue.offerUnsafe(events, { _tag: "Close", session });
          callback();
        },
      };

      const server = yield* Effect.acquireRelease(
        listenSmtpServer(options, smtpConfig.port, host).pipe(
          Effect.tapError(() => recordStatus({ smtpServer: 1 })),
          Effect.tap((listeningServer) =>
            Effect.sync(() => {
              // smtp-server wires both TLSSocket 'error' and '_tlsError' to _onError,
              // which emits the exact same Error object twice per failed STARTTLS upgrade.
              const seenServerErrors = new WeakSet<object>();
              listeningServer.on("error", (err) => {
                if (Predicate.isObject(err)) {
                  if (seenServerErrors.has(err)) return;
                  seenServerErrors.add(err);
                }
                Queue.offerUnsafe(events, {
                  _tag: "ServerError",
                  error: err as SmtpServerErrorLike,
                });
              });
            }),
          ),
        ),
        (listeningServer) =>
          Effect.callback<void>((resume) => {
            listeningServer.close(() => resume(Effect.void));
          }).pipe(Effect.tap(() => Effect.logInfo("SMTP server stopped"))),
      );

      const addr: unknown = server.server.address();
      const boundPort =
        Predicate.isObject(addr) && Predicate.isNumber(addr.port) ? addr.port : smtpConfig.port;

      const handle: SmtpServerHandle = {
        host,
        port: boundPort,
      };

      yield* Effect.forkScoped(
        guard.prune.pipe(Effect.repeat(Schedule.spaced(guard.config.tlsProbeWindow))),
      );

      if (smtpConfig.tls) {
        const tlsCfg = smtpConfig.tls;
        const reloadInterval = smtpConfig.tlsReloadInterval ?? "1 hour";
        const reloadOnce = loadTlsMaterial(tlsCfg).pipe(
          Effect.flatMap((nextTls) =>
            Effect.gen(function* () {
              const currentTls = yield* Ref.get(currentTlsRef);
              const changed =
                Option.isNone(currentTls) ||
                !currentTls.value.key.equals(nextTls.key) ||
                !currentTls.value.cert.equals(nextTls.cert);
              if (!changed) {
                yield* checkCertificateExpiry(nextTls.validity);
                return;
              }

              server.updateSecureContext({
                key: nextTls.key,
                cert: nextTls.cert,
              });
              yield* Ref.set(currentTlsRef, Option.some(nextTls));
              yield* Effect.logInfo("Reloaded SMTP TLS certificate").pipe(
                Effect.annotateLogs({
                  certPath: tlsCfg.certPath,
                  keyPath: tlsCfg.keyPath,
                }),
              );
              yield* recordStatus({ tlsReloads: 1 });
              yield* checkCertificateExpiry(nextTls.validity);
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              yield* Effect.logWarning("Failed reloading SMTP TLS certificate").pipe(
                Effect.annotateLogs({ cause: String(cause) }),
              );
              yield* recordStatus({ tlsCertificate: 1 });
              const currentTls = yield* Ref.get(currentTlsRef);
              if (Option.isSome(currentTls)) {
                yield* checkCertificateExpiry(currentTls.value.validity);
              }
            }),
          ),
        );

        yield* Effect.forkScoped(reloadOnce.pipe(Effect.repeat(Schedule.spaced(reloadInterval))));
      }

      yield* Effect.logInfo("SMTP server started").pipe(
        Effect.annotateLogs({
          host: handle.host,
          port: handle.port,
          tls: Boolean(smtpConfig.tls),
        }),
      );

      return SmtpServerService.of(handle);
    }),
  );
