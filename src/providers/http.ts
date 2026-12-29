import { ProviderError, TransportError } from '../core/types.ts';
import type { AttemptSink, Clock, ErrorClass, HttpRequest, HttpResponse, Provider, Transport } from '../core/types.ts';

export const DEFAULT_TIMEOUT_MS = 10_000;

export interface Api {
  provider: Provider;
  baseUrl: string;
  transport: Transport;
  clock: Clock;
  onAttempt: AttemptSink;
  /** The key or token. Goes into the authorization header and nowhere else. */
  secret: () => string;
}

function classify(status: number): ErrorClass {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status >= 500 && status <= 599) return 'server';
  if (status === 400 || status === 422) return 'validation';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  return 'unknown';
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/**
 * Which of the properties that the call named are missing, by HubSpot's `Property values were not valid: [{...}]` message.
 * Only names that we sent are taken from it, so nothing else that the message quotes can pass for one.
 */
function missingProperties(message: string, sent: string[]): string[] {
  try {
    const list = JSON.parse(message.slice(message.indexOf('['), message.lastIndexOf(']') + 1)) as ({ error?: unknown; name?: unknown } | null)[];
    const missing = list.filter((e) => e?.error === 'PROPERTY_DOESNT_EXIST').map((e) => e!.name);
    return [...new Set(sent)].filter((name) => missing.includes(name));
  } catch {
    return []; // not the documented shape: it names none
  }
}

function toError(provider: Provider, res: HttpResponse, secret: string, sent: string[]): ProviderError {
  // A provider may echo the credential back in its error text. It must not reach detail.
  const text = secret ? res.body.replaceAll(secret, '[redacted]') : res.body;
  let detail: unknown;
  try {
    detail = JSON.parse(text);
  } catch {
    detail = undefined;
  }
  const body = (detail ?? {}) as { error?: { code?: unknown }; category?: unknown; message?: unknown };
  let code: string | null;
  if (provider === 'stripe') {
    code = str(body.error?.code);
  } else {
    code = str(body.category);
    const message = str(body.message) ?? '';
    const existingId = res.status === 409 ? /Existing ID: (\d+)/.exec(message)?.[1] : undefined;
    if (existingId) detail = { existingId };
    if (code === 'PROPERTY_DOESNT_EXIST' || (res.status === 400 && message.includes('PROPERTY_DOESNT_EXIST'))) {
      code = 'PROPERTY_DOESNT_EXIST';
      detail = { properties: missingProperties(message, sent) };
    }
  }

  // Wait: retry-after (seconds, at least one), else HubSpot's interval header, else 10 s. The last two only on a 429.
  const retryAfter = res.headers['retry-after'];
  const interval = Number(res.headers['x-hubspot-ratelimit-interval-milliseconds']);
  let retryAfterMs: number | null = null;
  if (retryAfter && Number.isFinite(Number(retryAfter))) retryAfterMs = Math.max(1, Number(retryAfter)) * 1000;
  else if (res.status === 429) retryAfterMs = interval > 0 ? interval : 10_000;

  const errorClass = classify(res.status);
  // Without a class only the number says what it was. An answer that could not be read has none in its message.
  const message = errorClass === 'unknown' ? `${provider} unknown ${res.status}${code ? ` ${code}` : ''}` : undefined;
  return new ProviderError({ provider, status: res.status, errorClass, code, retryAfterMs, detail, message });
}

/**
 * One call to a provider. `template` is the path with `:name` placeholders, filled from `params`, so the
 * recorded route ("GET /v1/customers/:id") can never contain an id. Records an Attempt whatever happens.
 */
export async function call<T>(
  api: Api,
  method: HttpRequest['method'],
  template: string,
  o: {
    params?: Record<string, string>;
    query?: string;
    body?: string;
    contentType?: string;
    /** Stripe only: a repeat with the same key is answered and not carried out again. */
    idempotencyKey?: string;
    /** HubSpot only: the properties that the call names. */
    properties?: string[];
    /** True for a 2xx answer that is not a success (HubSpot's 207 with no result). */
    rejects?: (data: unknown) => boolean;
  } = {},
): Promise<T> {
  const route = `${method} ${template}`;
  const path = template.replace(/:(\w+)/g, (_, k: string) => {
    const v = o.params?.[k];
    // An empty id would turn "get one" into "list all".
    if (!v) throw new Error(`${route}: missing ${k}`);
    return encodeURIComponent(v);
  });
  const secret = api.secret();
  const req: HttpRequest = {
    method,
    url: `${api.baseUrl}${path}${o.query ? `?${o.query}` : ''}`,
    headers: { authorization: `Bearer ${secret}` },
  };
  if (o.body !== undefined) {
    req.headers['content-type'] = o.contentType ?? 'application/json';
    req.body = o.body;
  }
  if (o.idempotencyKey !== undefined) req.headers['idempotency-key'] = o.idempotencyKey;

  const at = api.clock.now();
  let status: number | null = null;
  let data: unknown;
  let err: ProviderError | null = null;
  try {
    const res = await api.transport(req, { timeoutMs: DEFAULT_TIMEOUT_MS });
    status = res.status;
    if (status >= 200 && status < 300) {
      data = res.body === '' ? undefined : JSON.parse(res.body);
      // Decided here, before the Attempt is written, so the record says failure. The credential stays out of detail.
      if (o.rejects?.(data)) {
        const detail = data === undefined ? undefined : JSON.parse(secret ? res.body.replaceAll(secret, '[redacted]') : res.body);
        err = new ProviderError({ provider: api.provider, status, errorClass: 'unknown', detail, message: status === 207 ? `${api.provider} unknown 207` : undefined });
      }
    } else err = toError(api.provider, res, secret, o.properties ?? []);
  } catch (e) {
    // No response (status null), or a 2xx whose body is not JSON (status set, class unknown).
    const unsent = status === null && !(e instanceof TransportError);
    err = new ProviderError({
      provider: api.provider, status, errorClass: e instanceof TransportError ? e.kind : 'unknown',
      message: unsent ? `the call to ${api.provider === 'stripe' ? 'Stripe' : 'HubSpot'} was never sent` : undefined,
    });
    // Not the second one's: the message of JSON.parse quotes the body, which may echo the credential.
    if (unsent) err.cause = e;
  }
  await api.onAttempt({
    provider: api.provider,
    route,
    status,
    errorClass: err?.errorClass ?? null,
    code: err?.code ?? null,
    latencyMs: api.clock.now().getTime() - at.getTime(),
    at,
    missingFields: err?.code === 'PROPERTY_DOESNT_EXIST' ? (err.detail as { properties: string[] }).properties : undefined,
  });
  if (err) throw err;
  return data as T;
}
