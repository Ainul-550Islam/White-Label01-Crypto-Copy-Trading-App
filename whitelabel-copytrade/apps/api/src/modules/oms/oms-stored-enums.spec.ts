import { OmsOrderIntentState, OmsTradeState, TradingVenue } from '@prisma/client';
import { OrderIntentState, TradeState } from './oms.types';
import { toStoredOrderIntentState, toStoredTradeState, toStoredTradingVenueOrNull } from './oms-stored-enums';

describe('toStoredOrderIntentState', () => {
  it.each(Object.values(OrderIntentState))('maps domain state %s onto the stored state of the same name', (state) => {
    expect(toStoredOrderIntentState(state)).toBe(state);
  });

  it('reaches every stored state: no stored value is left without a domain state', () => {
    const reached = new Set(Object.values(OrderIntentState).map(toStoredOrderIntentState));
    expect([...reached].sort()).toEqual(Object.values(OmsOrderIntentState).sort());
  });
});

describe('toStoredTradeState', () => {
  it.each(Object.values(TradeState))('maps domain state %s onto the stored state of the same name', (state) => {
    expect(toStoredTradeState(state)).toBe(state);
  });

  it('reaches every stored state: no stored value is left without a domain state', () => {
    const reached = new Set(Object.values(TradeState).map(toStoredTradeState));
    expect([...reached].sort()).toEqual(Object.values(OmsTradeState).sort());
  });
});

describe('toStoredTradingVenueOrNull', () => {
  it.each(Object.values(TradingVenue))('accepts the stored venue %s', (venue) => {
    expect(toStoredTradingVenueOrNull(venue)).toBe(venue);
  });

  it('ignores case and surrounding whitespace', () => {
    expect(toStoredTradingVenueOrNull('bybit')).toBe(TradingVenue.BYBIT);
    expect(toStoredTradingVenueOrNull('  Okx\t')).toBe(TradingVenue.OKX);
  });

  it.each([[''], ['   '], ['FTX'], ['BINANCE-FUTURES'], ['BIN ANCE'], ['constructor'], ['__proto__'], ['toString']])(
    'returns null for %p instead of guessing a venue',
    (venue) => {
      expect(toStoredTradingVenueOrNull(venue)).toBeNull();
    },
  );
});
