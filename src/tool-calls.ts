import { TOOL_CALL_TABLE } from "./tool-call-table";

// A tag can be pointed at other weights, so a result holds only for the digest that was run.
export function toolCallResult(model: string, digest: unknown) {
  if (typeof digest !== "string") return undefined;
  const own = digest.replace(/^sha256:/, "");
  return TOOL_CALL_TABLE.find(run => run.model === model && run.digest === own)?.result;
}
