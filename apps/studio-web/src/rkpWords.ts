/** Plain words for the values the repository knowledge (RKP) engine reports. */

/** "frontend_app" → "Frontend app", "DeploymentUnit" → "Deployment unit", "ConfigKey" → "Config key". */
export function words(value: string | undefined | null): string {
  const text = String(value ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s._-]+/).filter(Boolean)
    .map((word, index) => index === 0 || /^[A-Z0-9]{2,}$/.test(word) ? word : word.toLowerCase())
    .join(" ");
  return text ? text[0].toUpperCase() + text.slice(1) : "";
}

/** What kind of component the engine decided something is; "unknown" means it could not tell. */
export function componentKind(kind: string | undefined): string {
  return !kind || kind === "unknown" ? "Not classified" : words(kind);
}

const STATUS: Record<string, { label: string; tone: string }> = {
  supported: { label: "Confirmed", tone: "done" },
  declared: { label: "Declared", tone: "done" },
  inferred: { label: "Inferred", tone: "neutral" },
  ambiguous: { label: "Unclear", tone: "attention" },
  conflict: { label: "Conflicting", tone: "attention" },
  unknown: { label: "Not enough evidence", tone: "attention" },
};

/** How well the evidence backs a classification. */
export function evidenceStatus(status: string | undefined): { label: string; tone: string } {
  return STATUS[status ?? "unknown"] ?? { label: words(status) || "Not enough evidence", tone: "neutral" };
}

const TOPOLOGY: Record<string, string> = { single: "Single project", monorepo: "Several projects in one repository" };

export function topologyLabel(topology: string | undefined): string {
  return topology ? TOPOLOGY[topology] ?? words(topology) : "Layout not worked out";
}

const COVERAGE: Record<string, string> = {
  parse: "Files read",
  import_resolution: "Imports traced",
  route_to_handler: "Routes matched to code",
  data_access: "Data access found",
  contract_match: "Contracts matched",
  deployment_refs: "Deployment references",
  dependency_capability: "Dependencies recognised",
  architecture_patterns: "Architecture patterns",
  decisions: "Classifications decided",
  inventory: "Inventory",
};

export function coverageLabel(domain: string): string {
  return COVERAGE[domain] ?? words(domain);
}

/** "3 / 5", or a plain note when there was nothing of that kind to look at. */
export function coverageValue(numerator: number, denominator: number): string {
  return denominator ? `${numerator} of ${denominator}` : "Nothing to check";
}
