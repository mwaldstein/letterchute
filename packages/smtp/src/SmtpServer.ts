import fs from "node:fs/promises";
import type net from "node:net";
import {
  LetterchuteConfigService,
  EmailIngestor,
  EmailParseError,
  EmailRejectedError,
  StorageError,
  type Feed,
} from "@letterchute/core";
import { Cause, Context, Duration, Effect, Exit, Layer, Schedule } from "effect";
import {
  SMTPServer,
  type SMTPServerAddress,
  type SMTPServerDataStream,
  type SMTPServerOptions,
  type SMTPServerSession,
} from "smtp-server";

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
}

const loadTlsMaterial = async (
  tlsConfig: SmtpTlsConfig,
): Promise<{
  readonly key: Buffer;
  readonly cert: Buffer;
}> => {
  const [key, cert] = await Promise.all([
    fs.readFile(tlsConfig.keyPath),
    fs.readFile(tlsConfig.certPath),
  ]);
  return { key, cert };
};

export interface SmtpServerHandle {
  readonly port: number;
  readonly host: string;
}

export class SmtpServerService extends Context.Service<
  SmtpServerService,
  SmtpServerHandle
>()("@letterchute/smtp/SmtpServerService") {}

interface SmtpResponseError extends Error {
  responseCode?: number;
}

const makeSmtpError = (
  message: string,
  responseCode: number,
): SmtpResponseError => {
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
): Promise<{ readonly buffer: Buffer; readonly sizeExceeded: boolean }> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    let totalBytes = 0;
    let exceeded = false;

    stream.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.byteLength;
      if (totalBytes > maxMessageBytes) {
        exceeded = true;
      } else {
        chunks.push(buf);
      }
    });

    stream.on("error", (err) => {
      reject(err);
    });

    stream.on("end", () => {
      resolve({
        buffer: exceeded ? Buffer.alloc(0) : Buffer.concat(chunks),
        sizeExceeded: exceeded || Boolean(stream.sizeExceeded),
      });
    });
  });

export const makeSmtpServerLayer = (
  smtpConfig: SmtpServerConfig,
): Layer.Layer<
  SmtpServerService,
  StorageError | EmailRejectedError | Error,
  LetterchuteConfigService | EmailIngestor
> =>
  Layer.effect(
    SmtpServerService,
    Effect.gen(function* () {
      const config = yield* LetterchuteConfigService;
      const emailIngestor = yield* EmailIngestor;
      const context = yield* Effect.context<never>();
      const runExit = Effect.runPromiseExitWith(context);

      const host = smtpConfig.host ?? "0.0.0.0";
      const maxMessageBytes =
        smtpConfig.maxMessageBytes ?? config.maxEmailBytes;

      let currentTls = smtpConfig.tls
        ? yield* Effect.tryPromise({
            try: () => loadTlsMaterial(smtpConfig.tls!),
            catch: (cause) =>
              cause instanceof Error
                ? cause
                : new Error(
                    `Failed to load SMTP TLS certificates: ${String(cause)}`,
                  ),
          })
        : undefined;

      const tlsOptions: Pick<SMTPServerOptions, "key" | "cert"> = currentTls
        ? { key: currentTls.key, cert: currentTls.cert }
        : {};

      const sessionRecipients = new Map<string, Array<Feed>>();

      const handle = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: async () => {
            const options: SMTPServerOptions = {
              name: config.hostname,
              size: maxMessageBytes,
              disabledCommands: smtpConfig.tls
                ? ["AUTH"]
                : ["AUTH", "STARTTLS"],
              ...tlsOptions,
              onMailFrom(
                address: SMTPServerAddress,
                session: SMTPServerSession,
                callback: (err?: Error | null) => void,
              ) {
                sessionRecipients.set(session.id, []);
                void runExit(emailIngestor.validateSender(address.address)).then(
                  (exit) => {
                    if (Exit.isFailure(exit)) {
                      callback(toSmtpError(exit.cause));
                      return;
                    }
                    callback();
                  },
                );
              },
              onRcptTo(
                address: SMTPServerAddress,
                session: SMTPServerSession,
                callback: (err?: Error | null) => void,
              ) {
                void runExit(
                  emailIngestor.resolveRecipient(address.address),
                ).then((exit) => {
                  if (Exit.isFailure(exit)) {
                    callback(toSmtpError(exit.cause));
                    return;
                  }
                  const list = sessionRecipients.get(session.id) ?? [];
                  list.push(exit.value);
                  sessionRecipients.set(session.id, list);
                  callback();
                });
              },
              onData(
                stream: SMTPServerDataStream,
                session: SMTPServerSession,
                callback: (err?: Error | null, message?: string) => void,
              ) {
                void (async () => {
                  try {
                    const { buffer, sizeExceeded } = await readDataStream(
                      stream,
                      maxMessageBytes,
                    );
                    if (sizeExceeded) {
                      callback(
                        makeSmtpError(
                          `Message size exceeds maximum of ${maxMessageBytes} bytes`,
                          552,
                        ),
                      );
                      return;
                    }

                    const from = session.envelope.mailFrom
                      ? session.envelope.mailFrom.address
                      : "";
                    const recipients = sessionRecipients.get(session.id) ?? [];

                    const exit = await runExit(
                      emailIngestor.ingestRawEmail({
                        from,
                        recipients,
                        raw: buffer,
                      }),
                    );

                    if (Exit.isFailure(exit)) {
                      callback(toSmtpError(exit.cause));
                      return;
                    }

                    callback();
                  } catch (err) {
                    callback(
                      err instanceof Error
                        ? err
                        : makeSmtpError("Failed reading email data", 451),
                    );
                  } finally {
                    sessionRecipients.delete(session.id);
                    stream.resume();
                  }
                })();
              },
              onClose(
                session: SMTPServerSession,
                callback: (err?: Error | null) => void,
              ) {
                sessionRecipients.delete(session.id);
                callback();
              },
            };

            const server = new SMTPServer(options);

            await new Promise<void>((resolve, reject) => {
              const onStartupError = (err: Error) => {
                reject(err);
              };
              server.once("error", onStartupError);
              server.listen(smtpConfig.port, host, () => {
                server.off("error", onStartupError);
                resolve();
              });
            });

            server.on("error", (err) => {
              void runExit(
                Effect.logError("SMTP server error").pipe(
                  Effect.annotateLogs({ error: err.message }),
                ),
              );
            });

            const addr = server.server.address() as net.AddressInfo | string | null;
            const boundPort =
              addr !== null && typeof addr === "object"
                ? addr.port
                : smtpConfig.port;

            return {
              server,
              handle: {
                host,
                port: boundPort,
              } satisfies SmtpServerHandle,
            };
          },
          catch: (cause) =>
            cause instanceof Error
              ? cause
              : new Error(`Failed to start SMTP server: ${String(cause)}`),
        }),
        ({ server }) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                server.close(() => resolve());
              }),
          ).pipe(Effect.tap(() => Effect.logInfo("SMTP server stopped"))),
      );

      if (smtpConfig.tls) {
        const tlsCfg = smtpConfig.tls;
        const reloadInterval = smtpConfig.tlsReloadInterval ?? "1 hour";
        const reloadOnce = Effect.tryPromise({
          try: () => loadTlsMaterial(tlsCfg),
          catch: (cause) =>
            cause instanceof Error ? cause : new Error(String(cause)),
        }).pipe(
          Effect.flatMap((nextTls) => {
            const changed =
              currentTls === undefined ||
              !currentTls.key.equals(nextTls.key) ||
              !currentTls.cert.equals(nextTls.cert);
            if (!changed) return Effect.void;

            handle.server.updateSecureContext({
              key: nextTls.key,
              cert: nextTls.cert,
            });
            currentTls = nextTls;
            return Effect.logInfo("Reloaded SMTP TLS certificate").pipe(
              Effect.annotateLogs({
                certPath: tlsCfg.certPath,
                keyPath: tlsCfg.keyPath,
              }),
            );
          }),
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed reloading SMTP TLS certificate").pipe(
              Effect.annotateLogs({ cause: String(cause) }),
            ),
          ),
        );

        yield* Effect.forkScoped(
          reloadOnce.pipe(Effect.repeat(Schedule.spaced(reloadInterval))),
        );
      }

      yield* Effect.logInfo("SMTP server started").pipe(
        Effect.annotateLogs({
          host: handle.handle.host,
          port: handle.handle.port,
          tls: Boolean(smtpConfig.tls),
        }),
      );

      return handle.handle;
    }),
  );
