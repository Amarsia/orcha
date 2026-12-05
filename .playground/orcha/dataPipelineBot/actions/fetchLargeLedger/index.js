export default async function fetchLargeLedger({ accountId, recordCount = 500 }, ctx) {
  const count = Math.max(100, Math.min(2000, Number(recordCount) || 500));
  ctx.log(`Generating Tier 3 large ledger (${count} records, >64 KB) for`, accountId);

  const categories = ["EQUITY_SALE", "DIVIDEND", "DEPRECIATION", "R_AND_D_CREDIT", "STATE_TAX"];
  const records = Array.from({ length: count }, (_, index) => {
    const seq = index + 1;
    const amount = Number(((seq * 137.45) % 12000 + 250).toFixed(2));
    return {
      recordId: `TXN-${String(seq).padStart(5, "0")}`,
      accountId,
      category: categories[index % categories.length],
      amountUsd: amount,
      taxableAmountUsd: Number((amount * 0.85).toFixed(2)),
      postedDate: `2026-${String((index % 12) + 1).padStart(2, "0")}-${String((index % 28) + 1).padStart(2, "0")}`,
      counterparty: `Counterparty Entity #${(index % 40) + 1}`,
      memo: `Automated ledger line item ${seq} for ${accountId} carrying detailed reconciliation metadata`,
    };
  });

  return {
    accountId,
    generatedAt: "2026-12-02T00:00:00.000Z",
    totalRecords: records.length,
    records,
  };
}
