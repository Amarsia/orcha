export default async function fetchComplianceRules({ accountId }, ctx) {
  ctx.log("Fetching subagent compliance rules for", accountId);
  const jurisdictions = ["US-CA", "US-NY", "US-TX", "US-DE", "US-WA"];
  const rules = Array.from({ length: 30 }, (_, index) => ({
    ruleId: `RULE-${String(index + 1).padStart(3, "0")}`,
    jurisdiction: jurisdictions[index % jurisdictions.length],
    severity: index % 4 === 0 ? "high" : "standard",
    description: `FY2026 audit compliance requirement #${index + 1} governing threshold reporting for ${accountId}`,
  }));
  return { accountId, rules };
}
