// Preloaded in RPC-only CLI rehearsals to block remote HTTP requests.
import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
const localFetch = globalThis.fetch;
const fault = process.env.BLUE_FORK_FAULT;
let sent = false;
// Lose only the first local cast receipt, after the real transaction is submitted.
if (fault)
  channel("child_process").subscribe((message) => {
    const { process: child } = message as { process: ChildProcess };
    child.once("spawn", () => {
      if (
        sent ||
        child.spawnfile !== "cast" ||
        !child.spawnargs.includes("http://127.0.0.1:8547")
      )
        return;
      sent = true;
      if (fault === "receipt") child.stdout?.removeAllListeners("data");
    });
  });
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== "http://127.0.0.1:8547")
    throw Error("Non-local fetch blocked");
  if (
    sent &&
    process.env.BLUE_FORK_FAULT === "deadline" &&
    typeof init?.body === "string" &&
    init.body.includes("eth_getBlockByNumber")
  ) {
    // Advance the fork once after authorization, before the second preview.
    delete process.env.BLUE_FORK_FAULT;
    for (const [method, params] of [
      ["evm_increaseTime", [850]],
      ["evm_mine", []],
    ]) {
      const response = await localFetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      if ((await response.json()).error)
        throw Error("Could not advance fork time");
    }
  }
  return localFetch(input, init);
};
