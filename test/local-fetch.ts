// Preloaded in RPC-only CLI rehearsals to block remote HTTP requests.
const localFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== "http://127.0.0.1:8547")
    throw Error("Non-local fetch blocked");
  return localFetch(input, init);
};
