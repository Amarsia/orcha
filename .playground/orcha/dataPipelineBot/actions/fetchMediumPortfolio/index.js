export default async function fetchMediumPortfolio({ accountId }, ctx) {
  ctx.log("Fetching Tier 2 medium portfolio (~10 KB) for", accountId);
  const sectors = ["Technology", "Healthcare", "Energy", "Financials", "Industrials"];
  const holdings = Array.from({ length: 45 }, (_, index) => {
    const id = index + 1;
    return {
      holdingId: `HLD-${String(id).padStart(4, "0")}`,
      ticker: `SYM${String(id).padStart(2, "0")}`,
      sector: sectors[index % sectors.length],
      shares: 100 + index * 17,
      costBasisUsd: Number((42.5 + index * 3.15).toFixed(2)),
      marketPriceUsd: Number((58.25 + index * 4.05).toFixed(2)),
      jurisdiction: index % 3 === 0 ? "US-CA" : index % 3 === 1 ? "US-NY" : "US-TX",
      taxLotNotes: `Long-term qualified lot #${id} audited for FY2026 compliance tracking`,
    };
  });

  return {
    accountId,
    asOfDate: "2026-12-01",
    holdings,
  };
}
