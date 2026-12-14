// # Tests for the comparison half of `backup-restore-proof.sh`.
//
// # Responsibility: pin the three behaviours the proof depends on - that a restored database must match the
// # dump table for table, that a ledger transaction must sum to exactly zero, and that money is compared as
// # an exact decimal string rather than as a float.
//
// Why these tests exist at all: the proof's ledger half reported "balanced over 0 entrie(s)" for its whole
// life, because nothing in the demo or seed scenario posts a ledger entry. A vacuous pass and a passing test
// look identical from the outside, so the invariant is exercised here with fixtures - including the negative
// control, a transaction that does NOT balance, which is the case the runner has to catch.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { compareCounts, formatMinorUnits, ledgerImbalances, toMinorUnits } from './backup-compare.mjs';

describe('compareCounts', () => {
  it('reports nothing when every table matches', () => {
    assert.deepEqual(compareCounts({ users: 3, orders: 0 }, { users: 3, orders: 0 }), []);
  });

  it('names the table and both counts when one table lost a row', () => {
    const problems = compareCounts({ users: 3, orders: 7 }, { users: 2, orders: 7 });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /users: 3 rows in the backup, 2 in the restored database/);
  });

  it('distinguishes a table only the restored database has from one only the backup has', () => {
    const problems = compareCounts({ users: 1 }, { users: 1, ledger: 4 });
    assert.deepEqual(problems, ['ledger: only in the restored database (4 rows)']);
    const missing = compareCounts({ users: 1, ledger: 4 }, { users: 1 });
    assert.deepEqual(missing, ['ledger: only in the backup (4 rows)']);
  });

  it('treats an empty backup and an empty restore as equal, not as an error', () => {
    assert.deepEqual(compareCounts({}, {}), []);
  });
});

describe('ledgerImbalances', () => {
  // The sign convention the billing service writes: DEBIT is positive, CREDIT is negative, and the pair
  // shares one transaction id (source_type:source_id).
  const pair = (amount) => [
    { transactionId: 'INVOICE:inv-1', amount },
    { transactionId: 'INVOICE:inv-1', amount: `-${amount}` },
  ];

  it('accepts a double-entry pair that sums to zero', () => {
    assert.deepEqual(ledgerImbalances(pair('1250.00000000')), []);
  });

  it('accepts a posting of several entries that sum to zero', () => {
    const entries = [
      { transactionId: 'PAYMENT:pay-1', amount: '100.00' },
      { transactionId: 'PAYMENT:pay-1', amount: '25.50' },
      { transactionId: 'PAYMENT:pay-1', amount: '-125.50' },
    ];
    assert.deepEqual(ledgerImbalances(entries), []);
  });

  it('reports a transaction that does not balance, with the exact sum', () => {
    const problems = ledgerImbalances([{ transactionId: 'INVOICE:inv-2', amount: '100.00' }]);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /INVOICE:inv-2 sums to 100\.00000000, not 0/);
  });

  it('checks each transaction independently', () => {
    const problems = ledgerImbalances([
      { transactionId: 'A', amount: '10.00' },
      { transactionId: 'A', amount: '-10.00' },
      { transactionId: 'B', amount: '0.01' },
    ]);
    assert.deepEqual(problems, ['transaction B sums to 0.01000000, not 0']);
  });

  it('balances the case a float would get wrong', () => {
    // 0.1 + 0.2 !== 0.3 in binary floating point; in exact minor units it is exactly zero.
    const entries = [
      { transactionId: 'ROUNDING:r-1', amount: '0.1' },
      { transactionId: 'ROUNDING:r-1', amount: '0.2' },
      { transactionId: 'ROUNDING:r-1', amount: '-0.3' },
    ];
    assert.deepEqual(ledgerImbalances(entries), []);
  });

  it('reports nothing for an empty ledger - and that is why the caller must not call it "checked"', () => {
    assert.deepEqual(ledgerImbalances([]), []);
  });
});

describe('toMinorUnits', () => {
  it('reads whole and fractional amounts exactly', () => {
    assert.equal(toMinorUnits('0'), 0n);
    assert.equal(toMinorUnits('1'), 100_000_000n);
    assert.equal(toMinorUnits('1.5'), 150_000_000n);
    assert.equal(toMinorUnits('-1.5'), -150_000_000n);
    assert.equal(toMinorUnits('0.00000001'), 1n);
  });

  it('treats trailing zeros as zeros, not as a larger number', () => {
    assert.equal(toMinorUnits('2.50000000'), toMinorUnits('2.5'));
  });

  it('refuses anything that is not an exact decimal string', () => {
    for (const value of [1.5, 0.1 + 0.2, '1e-9', '0x10', '', ' 1', '1,000', null, undefined]) {
      assert.throws(() => toMinorUnits(value), /not an exact decimal string/, `accepted ${JSON.stringify(value)}`);
    }
  });

  it('refuses a ninth decimal place rather than rounding it away', () => {
    // `amount` is a VarChar in the schema, so nothing upstream stops this from arriving. Truncating it here
    // would let two different amounts compare equal - a money invariant that rounds is not an invariant.
    assert.throws(() => toMinorUnits('0.000000015'), /more than 8 decimal places/);
    assert.throws(() => toMinorUnits('-1.000000001'), /more than 8 decimal places/);
  });
});
describe('formatMinorUnits', () => {
  it('renders eight decimal places with the sign in front', () => {
    assert.equal(formatMinorUnits(0n), '0.00000000');
    assert.equal(formatMinorUnits(1n), '0.00000001');
    assert.equal(formatMinorUnits(-1n), '-0.00000001');
    assert.equal(formatMinorUnits(150_000_000n), '1.50000000');
  });

  it('round-trips every amount the ledger writes', () => {
    const cases = [
      ['0', '0.00000000'],
      ['1', '1.00000000'],
      ['1.5', '1.50000000'],
      ['-1.5', '-1.50000000'],
      ['0.00000001', '0.00000001'],
      ['987654.12345678', '987654.12345678'],
    ];
    for (const [input, expected] of cases) {
      assert.equal(formatMinorUnits(toMinorUnits(input)), expected, `round trip for ${input}`);
    }
  });
});
