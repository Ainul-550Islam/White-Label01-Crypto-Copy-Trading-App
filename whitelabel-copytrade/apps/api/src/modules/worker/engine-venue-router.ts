// # Responsibility: the pure table that says which execution engine serves which exchange, and refuses - never guesses - for an exchange no engine serves.
//
// WHY A TABLE AND NOT A DEFAULT
// -----------------------------
// One engine process serves one exchange (the compose profiles `venue-bybit` and `venue-okx` each run their own). A job
// that names Bybit must reach the Bybit engine or fail once, loudly: sending it to the Binance engine would be an order
// on the wrong exchange that looks like a success. So the only venue with a fallback is the default one - the stack that
// existed before venues were named - and every other venue without an entry throws.
//
// This file has no I/O and no framework dependency on purpose: the routing decision is a pure function of two strings,
// which is what lets the spec exhaust it.
//
// EXECUTION_ENGINE_URLS is a JSON object of venue -> engine URL, validated once at boot by `buildEngineVenueTable`:
//   {"bybit":"http://execution-engine-bybit:8093","okx":"http://execution-engine-okx:8093"}
// Known venues only, http(s) URLs only, and one venue per engine: two venues sharing a URL (or a non-default venue
// sharing the default engine's URL) is a misconfiguration the engine would answer with 409 VENUE_MISMATCH on every
// job, so it is refused here, at boot, instead.

/** Every exchange an execution engine can be built for. The engine's own schema accepts exactly these three. */
export const ENGINE_VENUES = ['binance', 'bybit', 'okx'] as const;
export type EngineVenue = (typeof ENGINE_VENUES)[number];

/** The venue an unnamed job belongs to, and the only one that may fall back to `EXECUTION_ENGINE_URL`. */
export const DEFAULT_ENGINE_VENUE: EngineVenue = 'binance';

/** The routing configuration is malformed. Raised at boot; a process that cannot route must not start. */
export class EngineVenueConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'EngineVenueConfigError';
  }
}

/** A job names a venue no engine is configured to serve. Terminal: retrying cannot make an engine appear. */
export class EngineNotConfiguredForVenueError extends Error {
  public readonly venue: string;

  public constructor(venue: string) {
    super(
      `no execution engine is configured for venue ${JSON.stringify(venue)}; ` +
        'add it to EXECUTION_ENGINE_URLS (only the default venue falls back to EXECUTION_ENGINE_URL)',
    );
    this.name = 'EngineNotConfiguredForVenueError';
    this.venue = venue;
  }
}

export interface EngineVenueTable {
  /** `EXECUTION_ENGINE_URL`, normalised: the engine of the default venue unless the map overrides it. */
  readonly defaultUrl: string;
  /** The explicit entries of `EXECUTION_ENGINE_URLS`, normalised. */
  readonly urls: ReadonlyMap<EngineVenue, string>;
}

export interface EngineRoute {
  /** What the command body names as `exchange`. */
  readonly exchange: EngineVenue;
  /** The engine that serves it, without a trailing slash. */
  readonly baseUrl: string;
}

const isEngineVenue = (value: string): value is EngineVenue => (ENGINE_VENUES as readonly string[]).includes(value);

/** `http(s)` only, no credentials, no query or fragment, no trailing slash: two spellings of one engine compare equal. */
function normaliseEngineUrl(raw: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new EngineVenueConfigError(`${label} is not a URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new EngineVenueConfigError(`${label} must be an http(s) URL`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new EngineVenueConfigError(`${label} must not carry credentials; the engine token is sent as a header`);
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

/**
 * Build the table once, at boot. `rawMap` is the value of `EXECUTION_ENGINE_URLS`; absent or blank means the default
 * stack (one engine, Binance), exactly as before venues were named.
 */
export function buildEngineVenueTable(defaultUrl: string, rawMap: string | undefined): EngineVenueTable {
  const base = normaliseEngineUrl(defaultUrl, 'EXECUTION_ENGINE_URL');
  const urls = new Map<EngineVenue, string>();
  if (rawMap !== undefined && rawMap.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawMap);
    } catch {
      throw new EngineVenueConfigError('EXECUTION_ENGINE_URLS must be a JSON object of venue to engine URL');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new EngineVenueConfigError('EXECUTION_ENGINE_URLS must be a JSON object of venue to engine URL');
    }
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const venue = key.trim().toLowerCase();
      if (!isEngineVenue(venue)) {
        throw new EngineVenueConfigError(
          `EXECUTION_ENGINE_URLS names unknown venue ${JSON.stringify(key)}; known venues: ${ENGINE_VENUES.join(', ')}`,
        );
      }
      if (urls.has(venue)) {
        throw new EngineVenueConfigError(`EXECUTION_ENGINE_URLS names venue ${venue} twice`);
      }
      if (typeof value !== 'string') {
        throw new EngineVenueConfigError(`EXECUTION_ENGINE_URLS entry for ${venue} must be a URL string`);
      }
      urls.set(venue, normaliseEngineUrl(value, `EXECUTION_ENGINE_URLS entry for ${venue}`));
    }
  }

  // One venue per engine. The default venue's engine is its explicit entry when it has one, else EXECUTION_ENGINE_URL.
  const owners = new Map<string, EngineVenue>();
  const claim = (venue: EngineVenue, url: string): void => {
    const existing = owners.get(url);
    if (existing !== undefined && existing !== venue) {
      throw new EngineVenueConfigError(
        `venues ${existing} and ${venue} are both routed to ${url}; one engine serves one venue`,
      );
    }
    owners.set(url, venue);
  };
  claim(DEFAULT_ENGINE_VENUE, urls.get(DEFAULT_ENGINE_VENUE) ?? base);
  for (const [venue, url] of urls) claim(venue, url);

  return { defaultUrl: base, urls };
}

/** A job's venue as an engine venue. Absent means the default; anything else must be one of the three. */
function toEngineVenue(venue: string | null | undefined): EngineVenue {
  if (venue === undefined || venue === null || venue.trim() === '') return DEFAULT_ENGINE_VENUE;
  const lowered = venue.trim().toLowerCase();
  if (!isEngineVenue(lowered)) throw new EngineNotConfiguredForVenueError(venue);
  return lowered;
}

/** Which engine serves this venue, and what the command body must call it. Throws for a venue nobody serves. */
export function resolveEngineRoute(table: EngineVenueTable, venue: string | null | undefined): EngineRoute {
  const engineVenue = toEngineVenue(venue);
  const mapped = table.urls.get(engineVenue);
  if (mapped !== undefined) return { exchange: engineVenue, baseUrl: mapped };
  if (engineVenue === DEFAULT_ENGINE_VENUE) return { exchange: engineVenue, baseUrl: table.defaultUrl };
  throw new EngineNotConfiguredForVenueError(engineVenue);
}
