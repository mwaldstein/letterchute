import fs from "node:fs/promises";
import type net from "node:net";
import {
  AtomizeConfigService,
  EmailIngestor,
  EmailParseError,
  EmailRejectedError,
  StorageError,
  type Feed,
} from "@atomize/core";
import { Cause, Context, Effect, Exit, Layer } from "effect";
import {
  SMTPServer,
  type SMTPServerAddress,
  type SMTPServerDataStream,
  type SMTPServerOptions,
  type SMTPServerSession,
} from "smtp-server";

export interface SmtpServerConfig {
  readonly host?: string | undefined;
  readonly port: number;
  readonly tls?:
    | {
        readonly keyPath: string;
        readonly certPath: string;
      }
    | undefined;
  readonly maxMessageBytes?: number | undefined;
}

export interface SmtpServerHandle {
  readonly port: number;
  readonly host: string;
}

export class SmtpServerService extends Context.Service<
  SmtpServerService,
  SmtpServerHandle
>()("@atomize/smtp/SmtpServerService") {}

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
  AtomizeConfigService | EmailIngestor
> =>
  Layer.effect(
    SmtpServerService,
    Effect.gen(function* () {
      const config = yield* AtomizeConfigService;
      const emailIngestor = yield* EmailIngestor;
      const context = yield* Effect.context<never>();
      const runExit = Effect.runPromiseExitWith(context);

      const host = smtpConfig.host ?? "0.0.0.0";
      const maxMessageBytes =
        smtpConfig.maxMessageBytes ?? config.maxEmailBytes;

      const tlsOptions: Pick<SMTPServerOptions, "key" | "cert"> = smtpConfig.tls
        ? yield* Effect.tryPromise({
            try: async () => {
              const [key, cert] = await Promise.all([
                fs.readFile(smtpConfig.tls!.keyPath),
                fs.readFile(smtpConfig.tls!.certPath),
              ]);
              return { key, cert };
            },
            catch: (cause) =>
              cause instanceof Error
                ? cause
                : new Error(`Failed to load SMTP TLS certificates: ${String(cause)}`),
          })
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
