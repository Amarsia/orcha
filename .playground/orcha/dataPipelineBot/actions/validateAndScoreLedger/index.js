import { createHash } from "node:crypto";

export default async function validateAndScoreLedger({ config, portfolio, records }, ctx) {
  ctx.log(
    `Validating ${records.length} ledger records + ${portfolio.holdings.length} holdings (threshold=${config.riskThreshold})`,
  );

  let totalGrossAmount = 0;
  let flaggedCount = 0;
  const hash = createHash("sha256");

  for (const record of records) {
    const amount = Number(record.amountUsd ?? 0);
    totalGrossAmount += amount;
    if (amount >= config.riskThreshold) {
      flaggedCount += 1;
    }
    hash.update(`${record.recordId}:${amount}|`);
  }

  return {
    passed: records.length > 0 && portfolio.holdings.length > 0,
    recordCount: records.length,
    holdingCount: portfolio.holdings.length,
    totalGrossAmount: Number(totalGrossAmount.toFixed(2)),
    flaggedCount,
    checksum: hash.digest("hex").slice(0, 16),
  };
}
