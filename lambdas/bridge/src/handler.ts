import { handleVisitorRequest } from "./bridge.ts";
import { createLambdaSink } from "./lambda-sink.ts";
import type { FunctionUrlEvent } from "./request.ts";
import { createRuntimeDeps } from "./runtime.ts";

const deps = createRuntimeDeps(process.env);

/** Lambda entry point: a response-streaming Function URL handler. */
export const handler = awslambda.streamifyResponse<FunctionUrlEvent>(
  async (event, responseStream) => {
    const sink = createLambdaSink(responseStream);
    await handleVisitorRequest(event, sink, deps);
    // Returning normally would let the runtime end the body as if it were complete; failing the invocation
    // after the response was committed is how the Visitor is shown a failed transfer.
    const aborted = sink.abortError();
    if (aborted) throw aborted;
  },
);
