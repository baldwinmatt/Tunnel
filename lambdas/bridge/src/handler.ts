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
    // After the bridge has logged and cancelled the CLI: the throw hands the invocation to the runtime.
    sink.throwIfAborted();
  },
);
