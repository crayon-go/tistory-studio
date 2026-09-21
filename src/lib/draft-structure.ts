export interface StructureNormalizationResult {
  bodyMd: string;
  changed: boolean;
  beforeH2: number;
  afterH2: number;
  demoted: number;
  removedLeadingSummary: boolean;
}

export function normalizeDraftStructure(bodyMd: string): StructureNormalizationResult {
  // Section count and leading quotes do not establish redundant content.
  // Preserve the existing result shape without deleting answers or nesting peers.
  const count = (bodyMd.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1\s*$/gm, "").match(/^##\s+/gm) ?? []).length;
  return {
    bodyMd,
    changed: false,
    beforeH2: count,
    afterH2: count,
    demoted: 0,
    removedLeadingSummary: false,
  };
}
