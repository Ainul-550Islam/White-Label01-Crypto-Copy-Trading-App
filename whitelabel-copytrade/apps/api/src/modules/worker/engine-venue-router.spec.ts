// # Verifies the venue-to-engine table: only the default venue falls back, every other unconfigured venue throws, and a malformed map refuses to boot
import {
  buildEngineVenueTable,
  DEFAULT_ENGINE_VENUE,
  ENGINE_VENUES,
  EngineNotConfiguredForVenueError,
  EngineVenueConfigError,
  resolveEngineRoute,
} from './engine-venue-router';

const DEFAULT_URL = 'http://execution-engine:8093';
const BYBIT_URL = 'http://execution-engine-bybit:8093';
const OKX_URL = 'http://execution-engine-okx:8093';
const MAP = JSON.stringify({ bybit: BYBIT_URL, okx: OKX_URL });

describe('the venue-to-engine table', () => {
  describe('with no EXECUTION_ENGINE_URLS (the default stack)', () => {
    const table = buildEngineVenueTable(DEFAULT_URL, undefined);

    it('serves the default venue from EXECUTION_ENGINE_URL', () => {
      expect(DEFAULT_ENGINE_VENUE).toBe('binance');
      expect(resolveEngineRoute(table, 'binance')).toEqual({ exchange: 'binance', baseUrl: DEFAULT_URL });
    });

    it.each([[undefined], [null], [''], ['   ']])('treats a job that names no venue (%p) as the default venue', (venue) => {
      expect(resolveEngineRoute(table, venue)).toEqual({ exchange: 'binance', baseUrl: DEFAULT_URL });
    });

    it.each([['bybit'], ['okx']])('refuses %s instead of sending it to the default engine', (venue) => {
      expect(() => resolveEngineRoute(table, venue)).toThrow(EngineNotConfiguredForVenueError);
    });

    it.each([[''], ['  ']])('treats a blank map (%p) as no map', (raw) => {
      expect(buildEngineVenueTable(DEFAULT_URL, raw).urls.size).toBe(0);
    });
  });

  describe('with a per-venue map', () => {
    const table = buildEngineVenueTable(DEFAULT_URL, MAP);

    it('sends each venue to its own engine and names it as the exchange', () => {
      expect(resolveEngineRoute(table, 'bybit')).toEqual({ exchange: 'bybit', baseUrl: BYBIT_URL });
      expect(resolveEngineRoute(table, 'okx')).toEqual({ exchange: 'okx', baseUrl: OKX_URL });
      expect(resolveEngineRoute(table, 'binance')).toEqual({ exchange: 'binance', baseUrl: DEFAULT_URL });
    });

    it('matches a venue as the OMS spells it: any case, surrounding whitespace', () => {
      expect(resolveEngineRoute(table, 'BYBIT').exchange).toBe('bybit');
      expect(resolveEngineRoute(table, ' Okx ').exchange).toBe('okx');
      expect(resolveEngineRoute(table, 'BINANCE').exchange).toBe('binance');
    });

    it.each([['kraken'], ['coinbase'], ['ftx'], ['binance-futures'], ['__proto__'], ['constructor']])(
      'refuses %s: no engine serves it, so no map entry can make it routable',
      (venue) => {
        expect(() => resolveEngineRoute(table, venue)).toThrow(EngineNotConfiguredForVenueError);
      },
    );

    it('names the venue it refused, so the job failure says which one', () => {
      try {
        resolveEngineRoute(table, 'kraken');
        throw new Error('expected a refusal');
      } catch (error) {
        expect(error).toBeInstanceOf(EngineNotConfiguredForVenueError);
        expect((error as EngineNotConfiguredForVenueError).venue).toBe('kraken');
        expect((error as Error).message).toContain('"kraken"');
      }
    });

    it('lets the map move the default venue to another engine', () => {
      const moved = buildEngineVenueTable(DEFAULT_URL, JSON.stringify({ binance: 'http://binance-engine:8093' }));
      expect(resolveEngineRoute(moved, 'binance').baseUrl).toBe('http://binance-engine:8093');
    });

    it('does not fall back for a configured table that simply lacks one venue', () => {
      const onlyBybit = buildEngineVenueTable(DEFAULT_URL, JSON.stringify({ bybit: BYBIT_URL }));
      expect(resolveEngineRoute(onlyBybit, 'bybit').baseUrl).toBe(BYBIT_URL);
      expect(() => resolveEngineRoute(onlyBybit, 'okx')).toThrow(EngineNotConfiguredForVenueError);
    });
  });

  describe('normalisation', () => {
    it('compares engines by origin and path, not by spelling', () => {
      const table = buildEngineVenueTable('http://execution-engine:8093/', JSON.stringify({ bybit: `${BYBIT_URL}///` }));
      expect(table.defaultUrl).toBe('http://execution-engine:8093');
      expect(resolveEngineRoute(table, 'bybit').baseUrl).toBe(BYBIT_URL);
    });

    it('keeps a path prefix, which a reverse proxy may need', () => {
      const table = buildEngineVenueTable(DEFAULT_URL, JSON.stringify({ okx: 'https://engines.example.test/okx/' }));
      expect(resolveEngineRoute(table, 'okx').baseUrl).toBe('https://engines.example.test/okx');
    });

    it('accepts venue keys in any case and trims them', () => {
      const table = buildEngineVenueTable(DEFAULT_URL, JSON.stringify({ ' ByBit ': BYBIT_URL }));
      expect(resolveEngineRoute(table, 'bybit').baseUrl).toBe(BYBIT_URL);
    });
  });

  describe('a malformed configuration refuses to build', () => {
    const refuse = (raw: string, defaultUrl = DEFAULT_URL) => () => buildEngineVenueTable(defaultUrl, raw);

    it.each([['not json'], ['[]'], ['"bybit"'], ['null'], ['42'], ['{"bybit":']])('rejects %p as not a JSON object', (raw) => {
      expect(refuse(raw)).toThrow(EngineVenueConfigError);
      expect(refuse(raw)).toThrow('JSON object');
    });

    it('rejects an unknown venue and lists the known ones', () => {
      expect(refuse(JSON.stringify({ kraken: BYBIT_URL }))).toThrow(/unknown venue "kraken".*binance, bybit, okx/);
    });

    it('rejects a venue named twice once case is ignored', () => {
      expect(refuse(`{"bybit":"${BYBIT_URL}","BYBIT":"${OKX_URL}"}`)).toThrow('twice');
    });

    it.each([[JSON.stringify({ bybit: 5 })], [JSON.stringify({ bybit: null })], [JSON.stringify({ bybit: ['x'] })]])(
      'rejects a non-string URL %s',
      (raw) => {
        expect(refuse(raw)).toThrow('must be a URL string');
      },
    );

    it.each([['ftp://engine:21'], ['engine:8093'], ['/relative'], ['file:///etc/passwd'], ['']])(
      'rejects %p as an engine URL',
      (url) => {
        expect(refuse(JSON.stringify({ bybit: url }))).toThrow(EngineVenueConfigError);
      },
    );

    it('rejects credentials in a URL: the token travels as a header', () => {
      expect(refuse(JSON.stringify({ bybit: 'http://user:secret@engine:8093' }))).toThrow('credentials');
    });

    it('rejects one engine serving two venues', () => {
      expect(refuse(JSON.stringify({ bybit: BYBIT_URL, okx: `${BYBIT_URL}/` }))).toThrow(/one engine serves one venue/);
    });

    it('rejects a non-default venue pointed at the default engine, however it is spelled', () => {
      expect(refuse(JSON.stringify({ bybit: 'http://execution-engine:8093/' }))).toThrow(/binance and bybit/);
    });

    it('rejects a default URL that is not http(s)', () => {
      expect(refuse('', 'redis://engine:6379')).toThrow('EXECUTION_ENGINE_URL must be an http(s) URL');
    });
  });

  it('knows exactly the three venues the engine schema accepts', () => {
    expect([...ENGINE_VENUES]).toEqual(['binance', 'bybit', 'okx']);
  });
});
