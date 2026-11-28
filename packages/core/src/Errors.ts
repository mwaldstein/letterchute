import { Data } from "effect";

export class FeedNotFoundError extends Data.TaggedError("FeedNotFoundError")<{
  readonly feedId: string;
}> {}

export class EntryNotFoundError extends Data.TaggedError("EntryNotFoundError")<{
  readonly feedId: string;
  readonly entryId: string;
}> {}

export class EnclosureNotFoundError extends Data.TaggedError(
  "EnclosureNotFoundError",
)<{
  readonly publicId: string;
  readonly filename: string;
}> {}

export class ValidationError extends Data.TaggedError("ValidationError")<{
  readonly field?: string | undefined;
  readonly message: string;
}> {}

export class StorageError extends Data.TaggedError("StorageError")<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

export class EmailParseError extends Data.TaggedError("EmailParseError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class EmailRejectedError extends Data.TaggedError("EmailRejectedError")<{
  readonly reason: string;
  readonly code?: number | undefined;
}> {}

export class WebSubError extends Data.TaggedError("WebSubError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}
