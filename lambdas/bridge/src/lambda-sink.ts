import type { Writable } from "node:stream";
import type { ResponseSink, ResponseStart } from "./ports.ts";

export interface InvocationContext {
  callbackWaitsForEmptyEventLoop: boolean;
}

interface AwsLambdaGlobal {
  streamifyResponse<Event>(
    handler: (event: Event, responseStream: Writable, context: InvocationContext) => Promise<void>,
  ): unknown;
  HttpResponseStream: {
    from(stream: Writable, metadata: Record<string, unknown>): Writable;
  };
}

declare global {
  // Provided by the Lambda Node runtime; absent anywhere else.
  var awslambda: AwsLambdaGlobal;
}

/**
 * How long the runtime may take to flush the error trailer. A Visitor that stopped reading can leave the
 * stream backpressured, and the runtime does not wait on that when it fails the invocation.
 */
export const ABORT_FLUSH_TIMEOUT_MS = 5_000;

/**
 * The failure the runtime reports for an aborted response. Its name is what the bridge's errors alarm
 * subtracts, so it must stay in step with `ABORT_ERROR_NAME` in `infra/lib/guardrails.ts`.
 */
export class ResponseAborted extends Error {
  override readonly name = "ResponseAborted";

  constructor() {
    super("response aborted");
  }
}

export interface LambdaSink extends ResponseSink {
  /**
   * Throws if a failure aborted a started response; the handler's last step. The runtime then ends the
   * response with an error trailer, which is how a streamed response is made to fail. If the trailer is
   * not flushed in time the stream is destroyed after all: that exits the execution environment, which
   * frees the invocation sooner than the function timeout would.
   */
  throwIfAborted(): void;
}

/** Adapts the Lambda response stream; `write` resolves when the runtime has taken the chunk. */
export function createLambdaSink(responseStream: Writable): LambdaSink {
  let stream: Writable = responseStream;
  let started = false;
  let viewerGone = false;
  let aborted = false;
  let ended = false;
  // A Visitor or CloudFront dropping mid-stream surfaces as 'error' (`socket hang up`); an 'error' event
  // with no listener is an uncaught exception that kills the execution environment. This listener exists
  // from creation so the event is never fatal, even before anyone calls `onClose`; `onClose` also listens
  // for 'error' so the departure is reported even if the runtime's stream does not emit 'close' after it.
  responseStream.on("error", () => {
    viewerGone = true;
  });
  responseStream.on("close", () => {
    viewerGone = true;
  });
  return {
    start(head: ResponseStart) {
      if (ended) return;
      started = true;
      stream = awslambda.HttpResponseStream.from(responseStream, {
        statusCode: head.status,
        headers: head.headers,
        cookies: head.cookies,
      });
    },
    // After `end` nothing more may reach the runtime; the handler ends a response whose request is
    // still running, and that request's late writes must neither throw nor reject.
    write(chunk) {
      if (ended) return Promise.resolve();
      return new Promise((resolve, reject) => {
        stream.write(chunk, (error) => (error ? reject(error) : resolve()));
      });
    },
    end() {
      ended = true;
      stream.end();
    },
    // The runtime's stream must never be destroyed on a failure: that rejects its internal response
    // promise before anything awaits it, and the unhandled rejection exits the execution environment.
    // Only a live, started response is marked aborted. A Visitor already gone has nobody to tell, a late
    // abort of an ended response must not fail it, and before the head the bridge's error page answers.
    destroy() {
      if (!started || viewerGone || stream.destroyed || stream.writableEnded) return;
      aborted = true;
    },
    throwIfAborted() {
      if (!aborted) return;
      const watchdog = setTimeout(() => responseStream.destroy(), ABORT_FLUSH_TIMEOUT_MS);
      watchdog.unref();
      responseStream.once("close", () => clearTimeout(watchdog));
      responseStream.once("finish", () => clearTimeout(watchdog));
      throw new ResponseAborted();
    },
    onClose(listener) {
      responseStream.on("close", listener);
      responseStream.on("error", listener);
    },
  };
}
