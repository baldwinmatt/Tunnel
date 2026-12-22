import type { Writable } from "node:stream";
import type { ResponseSink, ResponseStart } from "./ports.ts";

interface AwsLambdaGlobal {
  streamifyResponse<Event>(
    handler: (event: Event, responseStream: Writable) => Promise<void>,
  ): unknown;
  HttpResponseStream: {
    from(stream: Writable, metadata: Record<string, unknown>): Writable;
  };
}

declare global {
  // Provided by the Lambda Node runtime; absent anywhere else.
  var awslambda: AwsLambdaGlobal;
}

export interface LambdaSink extends ResponseSink {
  /** Set once the bridge aborted a response the Visitor had not already abandoned. */
  abortError(): Error | undefined;
}

/** Adapts the Lambda response stream; `write` resolves when the runtime has taken the chunk. */
export function createLambdaSink(responseStream: Writable): LambdaSink {
  let stream: Writable = responseStream;
  let abortError: Error | undefined;
  // A Visitor or CloudFront dropping mid-stream surfaces as 'error' (`socket hang up`); an 'error' event
  // with no listener is an uncaught exception that kills the execution environment. Departure is
  // reported through `onClose`; the listener here only keeps the event from being fatal before then.
  responseStream.on("error", () => undefined);
  return {
    start(head: ResponseStart) {
      stream = awslambda.HttpResponseStream.from(responseStream, {
        statusCode: head.status,
        headers: head.headers,
        cookies: head.cookies,
      });
    },
    write(chunk) {
      return new Promise((resolve, reject) => {
        stream.write(chunk, (error) => (error ? reject(error) : resolve()));
      });
    },
    end() {
      stream.end();
    },
    destroy() {
      if (stream.destroyed) return;
      abortError = new Error("response aborted");
      stream.destroy(abortError);
    },
    abortError: () => abortError,
    onClose(listener) {
      responseStream.on("close", listener);
      responseStream.on("error", listener);
    },
  };
}
