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

/** Adapts the Lambda response stream; `write` resolves when the runtime has taken the chunk. */
export function createLambdaSink(responseStream: Writable): ResponseSink {
  let stream: Writable = responseStream;
  // A Visitor or CloudFront dropping mid-stream surfaces as 'error' (`socket hang up`); an 'error' event
  // with no listener is an uncaught exception that kills the execution environment. This listener exists
  // from creation so the event is never fatal, even before anyone calls `onClose`; `onClose` also listens
  // for 'error' so the departure is reported even if the runtime's stream does not emit 'close' after it.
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
    // Destroying with an error, rather than ending, is meant to make CloudFront reset the connection so the
    // browser sees a failed transfer; deploy-check `streams.mid-body-interruption` verifies that. A stream
    // already ended or destroyed is left alone, so a late abort cannot turn a clean response into an error.
    destroy() {
      if (stream.destroyed || stream.writableEnded) return;
      stream.destroy(new Error("response aborted"));
    },
    onClose(listener) {
      responseStream.on("close", listener);
      responseStream.on("error", listener);
    },
  };
}
