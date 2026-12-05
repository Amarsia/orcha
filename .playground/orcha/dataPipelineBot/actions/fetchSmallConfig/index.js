export default async function fetchSmallConfig({ accountId }, ctx) {
  ctx.log("Fetching Tier 1 small config for", accountId);
  return {
    accountId,
    fiscalYear: 2026,
    currency: "USD",
    auditMode: "comprehensive",
    riskThreshold: 7500,
  };
}
