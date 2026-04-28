// ─── react-arch-inspector — shared types ─────────────────────────────────────

export interface InspectorStats {
  totalFiles: number;
  totalEdges: number;
  byType: Record<string, number>;
  issuesByType: Record<string, number>;
}

export interface InspectorIssue {
  type: 'DEAD_FILE' | 'TYPE_ONLY' | 'DUAL_HOOK' | 'UNGUARDED_LOG' | 'ASYNC_STUB' | 'TODO';
  severity: 'error' | 'warning' | 'info';
  affectedFiles: string[];
  description: string;
  tip: string;
}

export interface InspectorNode {
  id: string;
  label: string;
  type: string;
  loc: number;
  hasOwnState: boolean;
  exports: string[];
  issues: string[];  // issue type strings
}

export interface InspectorEdge {
  source: string;
  target: string;
}

export interface HubEntry {
  file: string;
  importedBy: number;
}

export interface LargestFile {
  file: string;
  loc: number;
  type: string;
}

export interface InspectorResult {
  version: string;
  rootDir: string;
  scannedAt: string;
  stats: InspectorStats;
  issues: InspectorIssue[];
  nodes: InspectorNode[];
  edges: InspectorEdge[];
  hubs: HubEntry[];
  largestFiles: LargestFile[];
}
