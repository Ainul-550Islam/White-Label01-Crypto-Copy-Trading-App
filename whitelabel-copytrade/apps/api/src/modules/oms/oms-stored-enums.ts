import { OmsOrderIntentState, OmsTradeState, TradingVenue } from '@prisma/client';
import { OrderIntentState, TradeState } from './oms.types';

/**
 * The OMS domain enums (`oms.types.ts`) and the enums Prisma stores (`OmsOrderIntentState`, `OmsTradeState`,
 * `TradingVenue`) carry the same names today but are different types. Every query filter and write goes through
 * these maps instead of a cast, so a state added on one side and not the other fails to compile here rather
 * than producing a filter value the database rejects at runtime.
 *
 * The maps are `Record<Domain, Stored>`: a missing domain key is a compile error, and the spec asserts the
 * other direction (every stored value is reachable).
 */

const STORED_ORDER_INTENT_STATE: Readonly<Record<OrderIntentState, OmsOrderIntentState>> = {
  [OrderIntentState.CREATED]: OmsOrderIntentState.CREATED,
  [OrderIntentState.VALIDATING]: OmsOrderIntentState.VALIDATING,
  [OrderIntentState.APPROVED]: OmsOrderIntentState.APPROVED,
  [OrderIntentState.SUBMITTED]: OmsOrderIntentState.SUBMITTED,
  [OrderIntentState.ACKNOWLEDGED]: OmsOrderIntentState.ACKNOWLEDGED,
  [OrderIntentState.PARTIALLY_FILLED]: OmsOrderIntentState.PARTIALLY_FILLED,
  [OrderIntentState.FILLED]: OmsOrderIntentState.FILLED,
  [OrderIntentState.CANCEL_REQUESTED]: OmsOrderIntentState.CANCEL_REQUESTED,
  [OrderIntentState.CANCELLED]: OmsOrderIntentState.CANCELLED,
  [OrderIntentState.REJECTED]: OmsOrderIntentState.REJECTED,
  [OrderIntentState.EXPIRED]: OmsOrderIntentState.EXPIRED,
  [OrderIntentState.REPLACED]: OmsOrderIntentState.REPLACED,
  [OrderIntentState.FAILED]: OmsOrderIntentState.FAILED,
  [OrderIntentState.RECONCILIATION_REQUIRED]: OmsOrderIntentState.RECONCILIATION_REQUIRED,
};

const STORED_TRADE_STATE: Readonly<Record<TradeState, OmsTradeState>> = {
  [TradeState.OPEN]: OmsTradeState.OPEN,
  [TradeState.PARTIAL]: OmsTradeState.PARTIAL,
  [TradeState.CLOSED]: OmsTradeState.CLOSED,
  [TradeState.RECONCILIATION_REQUIRED]: OmsTradeState.RECONCILIATION_REQUIRED,
};

const STORED_TRADING_VENUES: ReadonlySet<string> = new Set(Object.values(TradingVenue));

/** The stored `OmsOrderIntentState` for a domain order-intent state. */
export function toStoredOrderIntentState(state: OrderIntentState): OmsOrderIntentState {
  return STORED_ORDER_INTENT_STATE[state];
}

/** The stored `OmsTradeState` for a domain trade state. */
export function toStoredTradeState(state: TradeState): OmsTradeState {
  return STORED_TRADE_STATE[state];
}

/**
 * The stored `TradingVenue` for a venue name from a request, or `null` when the canonical table cannot hold it.
 * Matching ignores case and surrounding whitespace (`' bybit '` is `BYBIT`); it never guesses: a name that is
 * not an exact venue after that normalisation is `null`, and the caller decides what "no such venue" means
 * (the order search uses it to match no row rather than to drop the filter).
 */
export function toStoredTradingVenueOrNull(venue: string): TradingVenue | null {
  const normalised = venue.trim().toUpperCase();
  return STORED_TRADING_VENUES.has(normalised) ? (normalised as TradingVenue) : null;
}
