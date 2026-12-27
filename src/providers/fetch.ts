import { TransportError } from '../core/types.ts';
import type { Transport } from '../core/types.ts';
import { DEFAULT_TIMEOUT_MS } from './http.ts';

/** The Transport over the real network, on Node's own fetch. */
export const fetchTransport: Transport = async (req, opts) => {
  // Covers the whole answer, body included.
  const signal = AbortSignal.timeout(opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let request: Request;
  try {
    // A redirect comes back as the answer it is: following one would turn a POST into a GET.
    request = new Request(req.url, { method: req.method, headers: req.headers, body: req.body, redirect: 'manual', signal });
  } catch {
    // Node's own error quotes the header, so the key with it. Nothing was sent, so this is no TransportError.
    throw new Error('the request cannot be sent: its address or a header has a character that is not allowed');
  }
  try {
    const res = await fetch(request);
    return { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
  } catch {
    // Without the original error, which can hold what the other side sent.
    throw new TransportError(signal.aborted ? 'timeout' : 'connection');
  }
};
