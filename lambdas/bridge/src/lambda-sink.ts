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
      stream.destroy();
    },
    onClose(listener) {
      responseStream.on("close", listener);
    },
  };
}
