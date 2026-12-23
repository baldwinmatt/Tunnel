import { handleVisitorRequest } from "./bridge.ts";
import { createLambdaSink } from "./lambda-sink.ts";
import { HANDLER_CEILING_GRACE_MS, MAX_STREAM_DURATION_MS } from "./limits.ts";
import type { FunctionUrlEvent } from "./request.ts";
import { createRuntimeDeps } from "./runtime.ts";

const deps = createRuntimeDeps(process.env);

/** Lambda entry point: a response-streaming Function URL handler. */
export const handler = awslambda.streamifyResponse<FunctionUrlEvent>(
  async (event, responseStream, context) => {
    // The runtime otherwise waits for the event loop to empty after the response ends, and a leaked
    // handle would then pin the invocation to the function timeout.
    context.callbackWaitsForEmptyEventLoop = false;
    const sink = createLambdaSink(responseStream);
    await withinCeiling(handleVisitorRequest(event, sink, deps), () => sink.end());
    // After the bridge has logged and cancelled the CLI: the throw hands the invocation to the runtime.
    sink.throwIfAborted();
  },
);

/**
 * Settles with `work`, or runs `onCeiling` and resolves when the ceiling passes first. Before the head was
 * sent the response ends as the runtime's default, an empty 200.
 */
function withinCeiling(work: Promise<void>, onCeiling: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = deps.scheduler.after(MAX_STREAM_DURATION_MS + HANDLER_CEILING_GRACE_MS, () => {
      onCeiling();
      resolve();
    });
    work.then(
      () => {
        cancel();
        resolve();
      },
      (error: unknown) => {
        cancel();
        reject(error);
      },
    );
  });
}
