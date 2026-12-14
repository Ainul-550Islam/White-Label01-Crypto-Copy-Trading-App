// # The HTTP half of the full-stack suite: one client per principal, and the assertions the specs use.
//
// # Responsibility: talk to the API the way the browser does - cookies carried by hand, JSON in and out,
// # errors surfaced with their body - and provide the two assertions that make money claims meaningful:
// # `assertDecimalEqual` compares exact decimal strings (never floats) and `expectStatus` refuses a bare
// # 200 where a specific code was promised. Everything a spec needs to be honest lives here, so a spec
// # never has to reach for `Number()` or `toBeTruthy()` on a balance.
//
// # Deliberately not a general-purpose client: no retries (a POST that may have reached a venue is never
// # retried - that is the platform's own law, and a test client that retried would hide the bug), no
// # redirect following, no timeouts longer than the budget the suite declares.

/**
 * The device descriptor `POST /auth/login` demands. `LoginDto.deviceId` is required, so a login posted
 * with only an e-mail and a password is a **422 VALIDATION_ERROR** - not the 401 an authentication test
 * means to assert. A suite that forgets this passes its "wrong password" check for the wrong reason the
 * day the payload changes; naming it once is what stops that.
 */
export const LOGIN_DEVICE = Object.freeze({
  deviceId: 'e2e-suite',
  deviceName: 'E2E suite',
  platform: 'web',
});

export interface Principal {
  /** Who this client authenticates as - the only label that appears in a failure message. */
  readonly label: string;
  /** Tenant this principal belongs to; the isolation spec asserts on it. */
  readonly tenantId: string;
}

/**
 * The payload inside the platform's envelope (`{ success, data, meta }`). Every route answers with it, so
 * reading `response.body.tenantId` reads a property of the envelope and silently yields `undefined` - the
 * shape of bug that makes a spec assert nothing for months.
 */
export function envelopeData<T>(body: unknown): T | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const data = (body as { data?: unknown }).data;
  return typeof data === 'object' && data !== null ? (data as T) : undefined;
}

export interface ApiResponse<T = unknown> {
  readonly status: number;
  readonly body: T;
  /** Lower-cased header names, values joined. */
  readonly headers: Record<string, string>;
}

export interface ApiClientOptions {
  /** Base URL of the API, e.g. `http://127.0.0.1:4600`. */
  readonly baseUrl: string;
  readonly principal: Principal;
  /**
   * The tenant this client speaks for. The API resolves a tenant from the sub-domain, the domain and
   * `X-Tenant-Slug` before falling back to a default (tenant-resolution.middleware.ts); a client that
   * omits it is talking to whichever tenant is the default, which is the anonymous case.
   */
  readonly tenantSlug?: string;
}

/** One client per principal: cookies live in the client, as a browser's would. */
export class ApiClient {
  readonly baseUrl: string;

  readonly principal: Principal;

  private readonly cookies = new Map<string, string>();

  /** The access token a login returned. The API is token-only; the cookie map is for the web apps. */
  private accessToken?: string;

  private tenantSlug?: string;

  constructor(options: ApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.principal = options.principal;
    this.tenantSlug = options.tenantSlug;
  }

  /** Adopt a token obtained elsewhere (a seed, another client) for later calls. */
  setAccessToken(token: string): void {
    this.accessToken = token;
  }

  /** Point this client at a tenant; every later call carries `X-Tenant-Slug`. */
  setTenantSlug(slug: string): void {
    this.tenantSlug = slug;
  }

  /** Store a session cookie obtained by a login, so later calls are authenticated. */
  setCookie(name: string, value: string): void {
    this.cookies.set(name, value);
  }

  /** The cookies this client would send, for a failure message. */
  cookieHeader(): string {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  /** Any method; the specs name the verb they mean. */
  async request<T = unknown>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<ApiResponse<T>> {
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (this.cookies.size > 0) headers.cookie = this.cookieHeader();
    if (this.accessToken !== undefined) headers.authorization = `Bearer ${this.accessToken}`;
    if (this.tenantSlug !== undefined) headers['x-tenant-slug'] = this.tenantSlug;
    const response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });
    const text = await response.text();
    let parsed: unknown = null;
    if (text !== '') {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    for (const cookie of response.headers.getSetCookie?.() ?? []) {
      const [pair] = cookie.split(';');
      const index = pair?.indexOf('=') ?? -1;
      if (pair !== undefined && index > 0) this.cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
    // A successful login answers with the token pair in the body; harvest it the way the cookie jar below
    // harvests `Set-Cookie`, so a spec logs in once and the same client is authenticated afterwards.
    const issued = (parsed as { data?: { tokens?: { accessToken?: unknown } } } | null)?.data?.tokens?.accessToken;
    if (typeof issued === 'string' && issued !== '') this.accessToken = issued;
    const collected: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      collected[name.toLowerCase()] = value;
    });
    return { status: response.status, body: parsed as T, headers: collected };
  }

  get<T = unknown>(path: string): Promise<ApiResponse<T>> {
    return this.request<T>('GET', path);
  }

  post<T = unknown>(path: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>('POST', path, body);
  }

  put<T = unknown>(path: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>('PUT', path, body);
  }

  patch<T = unknown>(path: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>('PATCH', path, body);
  }

  delete<T = unknown>(path: string): Promise<ApiResponse<T>> {
    return this.request<T>('DELETE', path);
  }
}

/** A failure message that names the principal, the call and what came back. */
export function describeResponse(client: ApiClient, method: string, path: string, response: ApiResponse): string {
  const body = typeof response.body === 'string' ? response.body : JSON.stringify(response.body);
  const trimmed = body !== undefined && body.length > 600 ? `${body.slice(0, 600)}...` : body;
  return `${client.principal.label} ${method} ${path} -> ${response.status} ${trimmed ?? ''}`.trim();
}

/** Assert a specific status. A 200 where a 403 was promised is a failure, not a pass. */
export function expectStatus(client: ApiClient, method: string, path: string, response: ApiResponse, expected: number | number[]): void {
  const allowed = Array.isArray(expected) ? expected : [expected];
  if (!allowed.includes(response.status)) {
    throw new Error(`expected ${allowed.join(' or ')}: ${describeResponse(client, method, path, response)}`);
  }
}

/**
 * Compare two decimal strings exactly, as the API does: same scale may differ, value may not.
 * `'1.10'` equals `'1.1'`; `'1.10'` never equals `'1.1000000000000001'`, which is what parsing them
 * as floats would silently do.
 */
export function assertDecimalEqual(actual: unknown, expected: string, what: string): void {
  if (typeof actual !== 'string') {
    throw new Error(`${what}: expected the decimal as a string, got ${typeof actual} (${JSON.stringify(actual)})`);
  }
  const normalise = (value: string): string => {
    if (!/^-?\d+(\.\d+)?$/.test(value)) throw new Error(`${what}: ${JSON.stringify(value)} is not a plain decimal`);
    const negative = value.startsWith('-');
    const [whole = '0', fraction = ''] = (negative ? value.slice(1) : value).split('.');
    const trimmedFraction = fraction.replace(/0+$/, '');
    const digits = `${whole.replace(/^0+(?=\d)/, '')}${trimmedFraction === '' ? '' : `.${trimmedFraction}`}`;
    return digits === '0' ? '0' : `${negative ? '-' : ''}${digits}`;
  };
  const left = normalise(actual);
  const right = normalise(expected);
  if (left !== right) throw new Error(`${what}: ${JSON.stringify(actual)} is not ${JSON.stringify(expected)}`);
}

/** True when a decimal string represents zero, whatever its scale. */
export function isZeroDecimal(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (!/^-?\d+(\.\d+)?$/.test(value)) return false;
  return /^-?0(\.0+)?$/.test(value);
}
