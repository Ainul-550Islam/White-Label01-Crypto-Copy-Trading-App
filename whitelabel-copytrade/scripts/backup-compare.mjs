// # Compares a backup's row counts with the restored database's, and checks the ledger invariant.

// # Responsibility: the comparison half of `backup-restore-proof.sh`. Given two table->count maps, it
// # reports tables that differ, tables present on only one side, and whether every ledger transaction
// # still balances. It touches no database itself, which is what lets its tests run with fixtures and
// # no Docker.

/** Compare two `{ table: count }` maps. Empty result is the only pass. */
export function compareCounts(before, after) {
  const problems = [];
  const tables = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const table of [...tables].sort()) {
    const left = before[table];
    const right = after[table];
    if (left === undefined) problems.push(`${table}: only in the restored database (${right} rows)`);
    else if (right === undefined) problems.push(`${table}: only in the backup (${left} rows)`);
    else if (left !== right) problems.push(`${table}: ${left} rows in the backup, ${right} in the restored database`);
  }
  return problems;
}

/**
 * The ledger invariant: for every transaction, the sum of its entries is zero, in exact decimal
 * strings. Money is compared as strings, never as floats - a rounding difference in a float is the
 * difference between a ledger that balances and one that is off by a hundredth.
 */
export function ledgerImbalances(entries) {
  const byTransaction = new Map();
  for (const entry of entries) {
    const current = byTransaction.get(entry.transactionId) ?? 0n;
    byTransaction.set(entry.transactionId, current + toMinorUnits(entry.amount));
  }
  const problems = [];
  for (const [transactionId, total] of byTransaction) {
    if (total !== 0n) problems.push(`transaction ${transactionId} sums to ${formatMinorUnits(total)}, not 0`);
  }
  return problems;
}

/** Parse a decimal string into minor units (8 places), refusing anything that is not exact. */
export function toMinorUnits(amount) {
  if (typeof amount !== 'string' || !/^-?\d+(\.\d+)?$/.test(amount)) {
    throw new Error(`ledger amount ${JSON.stringify(amount)} is not an exact decimal string`);
  }
  const negative = amount.startsWith('-');
  const [whole, fraction = ''] = amount.replace('-', '').split('.');
  // `billing_ledger_entries.amount` is a VarChar, not a numeric(20,8): nothing in the column stops a ninth
  // decimal place from arriving, and slicing to eight used to make 0.000000014 and 0.000000019 compare equal.
  // A money invariant that rounds is not an invariant, so a value it cannot represent exactly is refused.
  if (fraction.length > 8) {
    throw new Error(`ledger amount ${JSON.stringify(amount)} has more than 8 decimal places`);
  }
  const padded = `${fraction}00000000`.slice(0, 8);
  const value = BigInt(whole) * 100_000_000n + BigInt(padded);
  return negative ? -value : value;
}

/** Render minor units back as a decimal string. */
export function formatMinorUnits(value) {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const whole = absolute / 100_000_000n;
  const fraction = (absolute % 100_000_000n).toString().padStart(8, '0');
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}
