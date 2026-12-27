import type { Band, Kind, Lane, Phase, PlacementKind, Predicate, Primitive, Shape } from '@inventarch/language';
import type { DeliveryView, Packet, PositionOutput } from '@inventarch/runtime';

export interface WorkspaceCandidate {
  readonly root: string;
  readonly name: string;
  readonly source: 'launch' | 'sibling' | 'registry' | 'custom';
  readonly active: boolean;
}

export interface BandSummary {
  readonly band: Band;
  readonly label: string;
  readonly count: number;
}

export interface CountItem {
  readonly key: string;
  readonly count: number;
}

export interface AdmissionFindingView {
  readonly check: string;
  readonly severity: string;
  readonly code: string;
  readonly path: string;
  readonly line: number;
  readonly message: string;
}

export interface AdmissionVerdictView {
  readonly check: string;
  readonly outcome: string;
  readonly count: number;
}

export interface LawStatusView {
  readonly identity: string;
  readonly name: string;
  readonly state: string;
  readonly severity?: string;
  readonly message?: string;
}

export interface ShadowView {
  readonly identity: string;
  readonly winner: string;
  readonly shadowed: string;
}

export interface UnadmittedView {
  readonly identity?: string;
  readonly word?: string;
  readonly name?: string;
  readonly band: Band;
  readonly path: string;
  readonly line: number;
  readonly code: string;
  readonly message: string;
}

export interface InstalledKitSummary {
  readonly id: string;
  readonly version: string;
  readonly source: string;
  readonly path?: string;
}

export interface RecentSessionView {
  readonly sessionId: string;
  readonly timestamp: string;
  readonly root: string;
  readonly workspace: string | null;
  readonly claim?: { readonly path: string; readonly mode: string };
}

export interface TaskPinView {
  readonly project: string;
  readonly task: string;
  readonly key: string;
  readonly kit?: string;
  readonly updatedAt?: string;
  readonly workspaceRoot?: string;
}

export interface WorkspaceScopeNode {
  readonly identity: string;
  readonly name: string;
  readonly band: Band;
  readonly sourcePath: string;
  readonly says?: string;
  readonly parent?: string;
  readonly depth: number;
  readonly declaredRoots: readonly string[];
  readonly authoredCount: number;
  readonly closureCount: number;
}

export interface WorkspaceScopeState {
  readonly workspaceIdentity: string | null;
  readonly workspaceName: string | null;
  readonly includeSharedBands: boolean;
}

export interface WorkspaceOverview {
  readonly root: string;
  readonly workspaceIdentity: string | null;
  readonly workspaceName: string;
  readonly workspaceSays?: string;
  readonly activeScope: WorkspaceScopeState;
  readonly workspaceTree: readonly WorkspaceScopeNode[];
  readonly kbSummary: {
    readonly hasSelectionFile: boolean;
    readonly selectedCount: number;
    readonly excludedCount: number;
    readonly nonAuthoredCount: number;
  };
  readonly revision: string;
  readonly authoredRevision: string;
  readonly capturedRevision?: string;
  readonly freshness: 'current' | 'stale' | 'no-capture';
  readonly workspaces: readonly WorkspaceCandidate[];
  readonly totals: {
    readonly records: number;
    readonly systems: number;
    readonly edges: number;
    readonly fieldRefs: number;
    readonly claims: number;
    readonly dangling: number;
    readonly documents: number;
    readonly playbooks: number;
    readonly decisions: number;
    readonly agents: number;
    readonly plans: number;
    readonly tasks: number;
    readonly unadmitted: number;
    readonly shadows: number;
  };
  readonly byBand: readonly BandSummary[];
  readonly byKind: readonly CountItem[];
  readonly byWord: readonly CountItem[];
  readonly bySystem: readonly CountItem[];
  readonly admission: {
    readonly outcome: string;
    readonly verdicts: readonly AdmissionVerdictView[];
    readonly findings: readonly AdmissionFindingView[];
    readonly shadows: readonly ShadowView[];
    readonly unadmitted: readonly UnadmittedView[];
    readonly laws: readonly LawStatusView[];
  };
  readonly declaredRoots: readonly { readonly workspace: string; readonly root: string }[];
  readonly words: readonly string[];
  readonly kits: readonly InstalledKitSummary[];
  readonly bindingsCount: number;
  readonly recentSessions: readonly RecentSessionView[];
  readonly taskPins: readonly TaskPinView[];
  readonly consultationsCount: number;
}

export interface GraphNodeView {
  readonly identity: string;
  readonly name: string;
  readonly displayName: string;
  readonly word: string;
  readonly kind: Kind;
  readonly lane: Lane;
  readonly system: string;
  readonly steward?: string;
  readonly band: Band;
  readonly placement: PlacementKind;
  readonly reach: string;
  readonly digest: string;
  readonly source: { readonly path: string; readonly line: number; readonly endLine: number };
  readonly says?: string;
  readonly title?: string;
  readonly status?: string;
  readonly severity?: string;
  readonly sourceLocator?: string;
  readonly cellCount: number;
  readonly sectionCount: number;
  readonly edgeCount: number;
  readonly kbStatus: 'selected' | 'excluded' | 'non-authored';
  readonly dimensions: Readonly<Record<string, unknown>>;
}

export interface GraphEdgeView {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: 'edge' | 'field-ref';
  readonly predicate?: Predicate;
  readonly spelling: string;
  readonly field?: string;
  readonly condition?: string;
  readonly declaredBy?: 'source' | 'target';
  readonly sourcePath?: string;
  readonly sourceLine?: number;
}

export interface GraphClaimView {
  readonly from: string;
  readonly field: string;
  readonly selection: string;
  readonly path: string;
  readonly line: number;
}

export interface GraphDanglingView {
  readonly from: string;
  readonly predicate: Predicate;
  readonly target: string;
  readonly path: string;
  readonly line: number;
}

export interface SystemTopologyView {
  readonly identity: string;
  readonly name: string;
  readonly band: Band;
  readonly steward?: string;
  readonly says?: string;
  readonly words: readonly string[];
  readonly recordCount: number;
  readonly edgeCount: number;
  readonly sourcePath: string;
  readonly sourceLine: number;
}

export interface WorkspaceGraphData {
  readonly root: string;
  readonly revision: string;
  readonly authoredRevision: string;
  readonly workspaceIdentity: string | null;
  readonly nodes: readonly GraphNodeView[];
  readonly edges: readonly GraphEdgeView[];
  readonly claims: readonly GraphClaimView[];
  readonly dangling: readonly GraphDanglingView[];
  readonly systems: readonly SystemTopologyView[];
}

export interface BuildStageMetric {
  readonly label: string;
  readonly value: string | number;
}

export interface BuildPipelineStage {
  readonly stage: number;
  readonly id: 'inputs' | 'registry' | 'resolution' | 'wiring' | 'admission';
  readonly title: string;
  readonly subtitle: string;
  readonly durationMs: number;
  readonly metrics: readonly BuildStageMetric[];
  readonly highlightNodes: readonly string[];
  readonly highlightBands?: readonly Band[];
  readonly highlightEdgeKinds?: readonly ('edge' | 'field-ref')[];
  readonly items: readonly {
    readonly label: string;
    readonly detail: string;
    readonly badge?: string;
    readonly tone?: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
  }[];
}

export interface BuildTraceResult {
  readonly root: string;
  readonly revision: string;
  readonly authoredRevision: string;
  readonly totalDurationMs: number;
  readonly stages: readonly BuildPipelineStage[];
}

export interface RecordFieldView {
  readonly key: string;
  readonly value: string;
  readonly refs: readonly { readonly discriminator: string; readonly name: string; readonly identity?: string }[];
  readonly when?: readonly string[];
  readonly line: number;
  readonly children?: readonly RecordFieldView[];
}

export interface RecordSectionView {
  readonly name: string;
  readonly line: number;
  readonly fields: readonly RecordFieldView[];
}

export interface RecordCellView {
  readonly phase: Phase;
  readonly primitive: Primitive;
  readonly primary: boolean;
  readonly text: string;
  readonly condition?: string;
  readonly line: number;
  readonly endLine: number;
}

export interface RecordRelationView {
  readonly direction: 'out' | 'in';
  readonly kind: 'edge' | 'field-ref';
  readonly label: string;
  readonly predicate?: Predicate;
  readonly counterpart: string;
  readonly counterpartWord?: string;
  readonly counterpartName?: string;
  readonly condition?: string;
  readonly declaredBy?: 'source' | 'target';
  readonly line?: number;
}

export interface RecordDetailView {
  readonly node: GraphNodeView;
  readonly absoluteFileUri: string;
  readonly head: readonly RecordFieldView[];
  readonly sections: readonly RecordSectionView[];
  readonly cells: readonly RecordCellView[];
  readonly relations: readonly RecordRelationView[];
  readonly claims: readonly GraphClaimView[];
  readonly selectors: readonly string[];
  readonly requirements: readonly { readonly id: string; readonly text: string }[];
  readonly rawSource?: {
    readonly path: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly text: string;
  };
  readonly linkedDocument?: {
    readonly locator: string;
    readonly path?: string;
    readonly digest?: string;
    readonly body?: string;
    readonly error?: string;
    readonly fileUri?: string;
  };
  readonly findings: readonly AdmissionFindingView[];
}

export interface DecisionRowView {
  readonly node: GraphNodeView;
  readonly choice?: string;
  readonly rationale?: string;
  readonly question?: string;
  readonly decided: boolean;
  readonly grounds: readonly string[];
  readonly supersedes: readonly string[];
  readonly supersededBy: readonly string[];
}

export interface AgentRowView {
  readonly node: GraphNodeView;
  readonly role?: string;
  readonly description?: string;
  readonly mandates: readonly {
    readonly identity: string;
    readonly name: string;
    readonly moves: readonly string[];
    readonly scope?: string;
    readonly covers: readonly string[];
  }[];
  readonly stewardedSystems: readonly string[];
}

export interface PlaybookRowView {
  readonly node: GraphNodeView;
  readonly subjectWords: readonly string[];
  readonly subjectKinds: readonly string[];
  readonly cells: readonly RecordCellView[];
}

export interface GovernanceRowView {
  readonly node: GraphNodeView;
  readonly severity: string;
  readonly lawState?: string;
  readonly subjectWords: readonly string[];
  readonly subjectKinds: readonly string[];
  readonly governs: readonly string[];
  readonly enforces: readonly string[];
}

export interface RecordsCatalogView {
  readonly root: string;
  readonly revision: string;
  readonly total: number;
  readonly records: readonly GraphNodeView[];
  readonly decisions: readonly DecisionRowView[];
  readonly agents: readonly AgentRowView[];
  readonly playbooks: readonly PlaybookRowView[];
  readonly governance: readonly GovernanceRowView[];
}

export interface DocumentEntryView {
  readonly path: string;
  readonly title: string;
  readonly bytes: number;
  readonly absoluteFileUri: string;
  readonly citedBy: readonly {
    readonly identity: string;
    readonly word: string;
    readonly name: string;
    readonly locator: string;
  }[];
  readonly coveredBy: readonly {
    readonly identity: string;
    readonly word: string;
    readonly name: string;
    readonly field: string;
  }[];
}

export interface DocumentBodyView {
  readonly path: string;
  readonly absoluteFileUri: string;
  readonly digest: string;
  readonly bytes: number;
  readonly body: string;
  readonly citedBy: readonly {
    readonly identity: string;
    readonly word: string;
    readonly name: string;
    readonly locator: string;
  }[];
}

export interface DeliveryPlansView {
  readonly root: string;
  readonly revision: string;
  readonly plans: readonly {
    readonly identity: string;
    readonly name: string;
    readonly title?: string;
    readonly status?: string;
    readonly band: Band;
  }[];
  readonly activePlan?: string;
  readonly view?: DeliveryView;
  readonly refusal?: {
    readonly code: string;
    readonly message: string;
    readonly next?: string;
  };
  readonly dagEdges: readonly { readonly from: string; readonly to: string; readonly satisfied: boolean; readonly via?: string }[];
}

export interface MethodCatalogueLaneView {
  readonly lane: string;
  readonly items: readonly {
    readonly key: string;
    readonly displayName?: string;
    readonly kit: string;
    readonly version: string;
    readonly capability?: string;
    readonly profile?: string;
    readonly description: string;
    readonly state: string;
  }[];
}

export interface MethodsSummaryView {
  readonly root: string;
  readonly kits: readonly InstalledKitSummary[];
  readonly lanes: readonly MethodCatalogueLaneView[];
  readonly pins: readonly TaskPinView[];
  readonly recentSessions: readonly RecentSessionView[];
}

export interface ConsultationStageView {
  readonly stage: number;
  readonly title: string;
  readonly summary: string;
  readonly nodeRoles: Readonly<Record<string, 'seat' | 'seed' | 'loaded' | 'rule' | 'applies' | 'pointer' | 'frontier' | 'omitted' | 'cell'>>;
  readonly activeEdgeIds: readonly string[];
  readonly gatedEdgeIds: readonly string[];
  readonly items: readonly {
    readonly identity: string;
    readonly label: string;
    readonly detail: string;
    readonly role: string;
  }[];
}

export interface ConsultationEvent {
  readonly id: string;
  readonly timestamp: string;
  readonly source: 'mcp-app' | 'mcp-door' | 'agent';
  readonly operation: string;
  readonly root: string;
  readonly revision?: string;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly summary: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly seat?: string;
  readonly shape?: Shape;
  readonly phase?: Phase;
  readonly primitive?: Primitive;
  readonly digest?: string;
  readonly nodeRoles: Readonly<Record<string, 'seat' | 'seed' | 'loaded' | 'rule' | 'applies' | 'pointer' | 'frontier' | 'omitted' | 'cell'>>;
  readonly activeEdges: readonly { readonly from: string; readonly to: string; readonly label: string }[];
  readonly gatedEdges: readonly { readonly from: string; readonly to: string; readonly label: string; readonly reason?: string }[];
  readonly counts: {
    readonly loaded: number;
    readonly rules: number;
    readonly appliesByWord: number;
    readonly cells: number;
    readonly omitted: number;
    readonly pointers: number;
    readonly frontier: number;
    readonly tokensUsed?: number;
    readonly tokensBudget?: number;
  };
  readonly stages?: readonly ConsultationStageView[];
}

export interface PositionConsultationResult {
  readonly event: ConsultationEvent;
  readonly output?: PositionOutput;
  readonly error?: { readonly code: string; readonly message: string; readonly next?: string };
}

export interface ContextConsultationResult {
  readonly event: ConsultationEvent;
  readonly packet?: Packet;
  readonly error?: { readonly code: string; readonly message: string };
}

export interface KbUnavailableItem {
  readonly identity: string;
  readonly path?: string;
  readonly code?: string;
  readonly message: string;
}

export interface KbOverviewResult {
  readonly root: string;
  readonly revision: string;
  readonly activeScope: WorkspaceScopeState;
  readonly hasSelectionFile: boolean;
  readonly selectionJson?: unknown;
  readonly counts: {
    readonly totalAdmitted: number;
    readonly selected: number;
    readonly excludedBySelection: number;
    readonly nonAuthored: number;
    readonly unavailableBodies: number;
  };
  readonly check?: {
    readonly ok: boolean;
    readonly sourceId: string;
    readonly snapshot: string;
    readonly records: number;
    readonly unavailable: readonly KbUnavailableItem[];
    readonly admission: {
      readonly ok: boolean;
      readonly meaning: string;
      readonly unavailableChecks?: readonly string[];
    };
  };
  readonly checkError?: string;
  readonly selectedRecords: readonly GraphNodeView[];
  readonly excludedRecords: readonly GraphNodeView[];
}

export interface KbSearchHitView {
  readonly identity: string;
  readonly word?: string;
  readonly name?: string;
  readonly system?: string;
  readonly excerpt: string;
  readonly citation: Readonly<Record<string, unknown>>;
}

export interface KbSearchResult {
  readonly query: string;
  readonly ok: boolean;
  readonly sourceId?: string;
  readonly snapshot?: string;
  readonly truncated?: boolean;
  readonly incomplete?: boolean;
  readonly results: readonly KbSearchHitView[];
  readonly error?: string;
}

export interface KbReadResult {
  readonly ok: boolean;
  readonly locator: string;
  readonly identity?: string;
  readonly body?: string;
  readonly bodySha256?: string;
  readonly sourcePath?: string;
  readonly bodyPath?: string | null;
  readonly citation?: Readonly<Record<string, unknown>>;
  readonly error?: string;
}

export interface KbTraverseResult {
  readonly ok: boolean;
  readonly identity: string;
  readonly steps: number;
  readonly identities: readonly string[];
  readonly edges: readonly { readonly from: string; readonly to: string; readonly predicate: string }[];
  readonly truncated: boolean;
  readonly error?: string;
}

export interface ExplorerLaunchPayload {
  readonly view: 'graph' | 'overview' | 'kb' | 'systems' | 'decisions' | 'agents' | 'playbooks' | 'plans' | 'records' | 'documents';
  readonly root: string;
  readonly workspaceName: string;
  readonly workspaceIdentity: string | null;
  readonly revision: string;
  readonly authoredRevision: string;
  readonly focusRecord?: string;
  readonly initialConsultation?: ConsultationEvent;
  readonly summaryText: string;
}
