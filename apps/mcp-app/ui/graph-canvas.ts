import type { GraphEdgeView, GraphNodeView, WorkspaceGraphData } from '../src/types.js';

export type GraphLayoutMode = 'force' | 'layers' | 'concentric';
export type GraphColorMode = 'role' | 'system' | 'kind' | 'band' | 'kb';
export type NodeRole = 'seat' | 'seed' | 'loaded' | 'rule' | 'applies' | 'pointer' | 'frontier' | 'omitted' | 'cell';

export interface GraphOverlay {
  readonly mode: 'none' | 'build' | 'consult';
  readonly title?: string;
  readonly nodeRoles?: Readonly<Record<string, NodeRole>>;
  readonly highlightNodes?: ReadonlySet<string>;
  readonly highlightBands?: ReadonlySet<number>;
  readonly highlightEdgeKinds?: ReadonlySet<'edge' | 'field-ref'>;
  readonly activeEdges?: readonly { readonly from: string; readonly to: string; readonly label: string }[];
  readonly gatedEdges?: readonly { readonly from: string; readonly to: string; readonly label: string; readonly reason?: string }[];
}

export interface GraphCanvasOptions {
  readonly canvas: HTMLCanvasElement;
  readonly tooltip: HTMLElement;
  readonly onSelectNode: (identity: string) => void;
  readonly onSeatNode: (identity: string) => void;
}

interface SimNode {
  readonly data: GraphNodeView;
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
}

const SYSTEM_PALETTE = [
  '#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6',
  '#14b8a6', '#f97316', '#3b82f6', '#84cc16', '#ef4444', '#06b6d4',
];

const KIND_COLORS: Readonly<Record<string, string>> = {
  definition: '#3b82f6',
  governance: '#ef4444',
  policy: '#f97316',
  binding: '#8b5cf6',
  contract: '#14b8a6',
  check: '#10b981',
  template: '#ec4899',
};

const BAND_COLORS: Readonly<Record<number, string>> = {
  100: '#6366f1',
  90: '#0ea5e9',
  50: '#14b8a6',
  10: '#64748b',
  0: '#f59e0b',
};

export const ROLE_COLORS: Readonly<Record<NodeRole, string>> = {
  seat: '#4f46e5',
  seed: '#10b981',
  loaded: '#0ea5e9',
  rule: '#ef4444',
  applies: '#a855f7',
  cell: '#14b8a6',
  pointer: '#64748b',
  frontier: '#f59e0b',
  omitted: '#fb7185',
};

export class ContextGraphCanvas {
  readonly #canvas: HTMLCanvasElement;
  readonly #ctx: CanvasRenderingContext2D;
  readonly #tooltip: HTMLElement;
  readonly #onSelect: (id: string) => void;
  readonly #onSeat: (id: string) => void;

  #graph: WorkspaceGraphData | null = null;
  #nodes: SimNode[] = [];
  #nodeMap = new Map<string, SimNode>();
  #edges: GraphEdgeView[] = [];
  #systemColors = new Map<string, string>();

  #layout: GraphLayoutMode = 'force';
  #colorMode: GraphColorMode = 'system';
  #showEdges = true;
  #showFieldRefs = true;
  #showLabels = true;
  #filterSystem = '';
  #filterKind = '';
  #filterBand = '';
  #filterQuery = '';
  #selectedId: string | null = null;
  #hoveredId: string | null = null;
  #overlay: GraphOverlay = { mode: 'none' };

  #panX = 0;
  #panY = 0;
  #zoom = 1;
  #draggingCanvas = false;
  #dragNode: SimNode | null = null;
  #dragStartX = 0;
  #dragStartY = 0;
  #moved = false;
  #simTicks = 0;
  #rafId = 0;
  #pulsePhase = 0;
  #dark = false;
  #width = 800;
  #height = 600;
  #resizeObs: ResizeObserver;

  constructor(options: GraphCanvasOptions) {
    this.#canvas = options.canvas;
    const ctx = this.#canvas.getContext('2d');
    if (!ctx) throw new Error('Could not acquire 2D canvas context');
    this.#ctx = ctx;
    this.#tooltip = options.tooltip;
    this.#onSelect = options.onSelectNode;
    this.#onSeat = options.onSeatNode;

    this.#bindEvents();
    this.#resizeObs = new ResizeObserver(() => this.#resize());
    this.#resizeObs.observe(this.#canvas.parentElement ?? this.#canvas);
    this.#resize();
    this.#loop();
  }

  destroy(): void {
    cancelAnimationFrame(this.#rafId);
    this.#resizeObs.disconnect();
  }

  setTheme(dark: boolean): void {
    this.#dark = dark;
  }

  setData(graph: WorkspaceGraphData): void {
    this.#graph = graph;
    this.#systemColors.clear();
    const systems = [...new Set(graph.nodes.map((n) => n.system))].sort();
    systems.forEach((sys, i) => this.#systemColors.set(sys, SYSTEM_PALETTE[i % SYSTEM_PALETTE.length]!));

    const prevPos = new Map(this.#nodes.map((n) => [n.data.identity, { x: n.x, y: n.y }]));
    this.#nodes = graph.nodes.map((n, idx) => {
      const prev = prevPos.get(n.identity);
      const angle = (idx / Math.max(1, graph.nodes.length)) * Math.PI * 2;
      const dist = 120 + (idx % 7) * 34;
      const r =
        n.word === 'workspace'
          ? 14
          : n.word === 'system'
            ? 12
            : n.word === 'plan' || n.word === 'playbook' || n.word === 'decision'
              ? 9.5
              : Math.min(11, 6 + Math.sqrt(n.edgeCount) * 0.9);
      return {
        data: n,
        x: prev ? prev.x : Math.cos(angle) * dist,
        y: prev ? prev.y : Math.sin(angle) * dist,
        vx: 0,
        vy: 0,
        radius: r,
      };
    });
    this.#nodeMap = new Map(this.#nodes.map((n) => [n.data.identity, n]));
    this.#edges = [...graph.edges];
    this.applyLayout(this.#layout, true);
  }

  setFilters(filters: {
    readonly system?: string;
    readonly kind?: string;
    readonly band?: string;
    readonly query?: string;
  }): void {
    if (filters.system !== undefined) this.#filterSystem = filters.system;
    if (filters.kind !== undefined) this.#filterKind = filters.kind;
    if (filters.band !== undefined) this.#filterBand = filters.band;
    if (filters.query !== undefined) this.#filterQuery = filters.query.trim().toLowerCase();
  }

  setDisplay(opts: {
    readonly layout?: GraphLayoutMode;
    readonly colorMode?: GraphColorMode;
    readonly showEdges?: boolean;
    readonly showFieldRefs?: boolean;
    readonly showLabels?: boolean;
  }): void {
    if (opts.colorMode !== undefined) this.#colorMode = opts.colorMode;
    if (opts.showEdges !== undefined) this.#showEdges = opts.showEdges;
    if (opts.showFieldRefs !== undefined) this.#showFieldRefs = opts.showFieldRefs;
    if (opts.showLabels !== undefined) this.#showLabels = opts.showLabels;
    if (opts.layout !== undefined && opts.layout !== this.#layout) {
      this.applyLayout(opts.layout, true);
    }
  }

  setSelected(identity: string | null): void {
    this.#selectedId = identity;
  }

  setOverlay(overlay: GraphOverlay): void {
    this.#overlay = overlay;
    if (overlay.mode === 'consult' && this.#layout === 'concentric') {
      this.applyLayout('concentric', true);
    }
  }

  focusNode(identity: string): void {
    const node = this.#nodeMap.get(identity);
    if (!node) return;
    this.#selectedId = identity;
    this.#zoom = Math.max(this.#zoom, 1.15);
    this.#panX = this.#width / 2 - node.x * this.#zoom;
    this.#panY = this.#height / 2 - node.y * this.#zoom;
  }

  zoomBy(factor: number): void {
    const cx = this.#width / 2;
    const cy = this.#height / 2;
    const wx = (cx - this.#panX) / this.#zoom;
    const wy = (cy - this.#panY) / this.#zoom;
    this.#zoom = Math.max(0.18, Math.min(4.2, this.#zoom * factor));
    this.#panX = cx - wx * this.#zoom;
    this.#panY = cy - wy * this.#zoom;
  }

  fitToView(): void {
    const visible = this.#nodes.filter((n) => this.#isVisible(n.data));
    if (visible.length === 0) return;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const n of visible) {
      if (n.x < minX) minX = n.x;
      if (n.x > maxX) maxX = n.x;
      if (n.y < minY) minY = n.y;
      if (n.y > maxY) maxY = n.y;
    }
    const pad = 72;
    const spanX = Math.max(120, maxX - minX + pad * 2);
    const spanY = Math.max(120, maxY - minY + pad * 2);
    this.#zoom = Math.max(0.22, Math.min(1.65, Math.min(this.#width / spanX, this.#height / spanY)));
    const midX = (minX + maxX) / 2;
    const midY = (minY + maxY) / 2;
    this.#panX = this.#width / 2 - midX * this.#zoom;
    this.#panY = this.#height / 2 - midY * this.#zoom;
  }

  applyLayout(mode: GraphLayoutMode, fit = false): void {
    this.#layout = mode;
    if (this.#nodes.length === 0) return;

    if (mode === 'layers') {
      this.#simTicks = 0;
      const tierOf = (n: GraphNodeView): number => {
        if (n.word === 'workspace' || n.word === 'system') return 0;
        if (n.kind === 'governance' || n.kind === 'policy' || n.word === 'agent' || n.word === 'mandate') return 1;
        if (n.word === 'playbook' || n.kind === 'contract' || n.word === 'schema' || n.word === 'authoring-guide') return 2;
        if (n.word === 'decision' || n.word === 'plan' || n.word === 'milestone' || n.word === 'spec') return 3;
        return 4;
      };
      const buckets: SimNode[][] = [[], [], [], [], []];
      for (const n of this.#nodes) buckets[tierOf(n.data)]!.push(n);
      buckets.forEach((tier, tIdx) => {
        tier.sort((a, b) => a.data.system.localeCompare(b.data.system) || a.data.name.localeCompare(b.data.name));
        const cols = Math.max(1, Math.min(tier.length, 16));
        const spacingX = 74;
        const rowGap = 54;
        tier.forEach((node, i) => {
          const row = Math.floor(i / cols);
          const col = i % cols;
          const rowLen = Math.min(cols, tier.length - row * cols);
          node.x = (col - (rowLen - 1) / 2) * spacingX;
          node.y = tIdx * 165 - 300 + row * rowGap;
          node.vx = 0;
          node.vy = 0;
        });
      });
    } else if (mode === 'concentric') {
      this.#simTicks = 0;
      const roles = this.#overlay.nodeRoles ?? {};
      const rings: SimNode[][] = [[], [], [], [], []];
      for (const n of this.#nodes) {
        const role = roles[n.data.identity];
        if (role === 'seat' || (!role && n.data.identity === this.#selectedId)) rings[0]!.push(n);
        else if (role === 'seed') rings[1]!.push(n);
        else if (role === 'loaded' || role === 'rule' || role === 'cell') rings[2]!.push(n);
        else if (role === 'applies' || role === 'pointer' || role === 'omitted') rings[3]!.push(n);
        else rings[4]!.push(n);
      }
      const radii = [0, 125, 240, 355, 495];
      rings.forEach((ring, rIdx) => {
        const rad = radii[rIdx]!;
        if (ring.length === 1 && rIdx === 0) {
          ring[0]!.x = 0;
          ring[0]!.y = 0;
          return;
        }
        ring.forEach((node, i) => {
          const angle = (i / Math.max(1, ring.length)) * Math.PI * 2 - Math.PI / 2;
          const jitter = rIdx === 4 ? (i % 3) * 34 : 0;
          node.x = Math.cos(angle) * (rad + jitter);
          node.y = Math.sin(angle) * (rad + jitter);
          node.vx = 0;
          node.vy = 0;
        });
      });
    } else {
      // Seed around system clusters and let force ticks settle cleanly
      const systems = [...new Set(this.#nodes.map((n) => n.data.system))].sort();
      const clusterRadius = Math.max(180, Math.min(420, systems.length * 36));
      const anchors = new Map<string, { x: number; y: number }>();
      systems.forEach((sys, i) => {
        const a = (i / Math.max(1, systems.length)) * Math.PI * 2 - Math.PI / 2;
        anchors.set(sys, { x: Math.cos(a) * clusterRadius, y: Math.sin(a) * clusterRadius });
      });
      const countPerSys = new Map<string, number>();
      for (const n of this.#nodes) {
        const anchor = anchors.get(n.data.system) ?? { x: 0, y: 0 };
        const idx = countPerSys.get(n.data.system) ?? 0;
        countPerSys.set(n.data.system, idx + 1);
        const a = idx * 2.3999632; // golden angle
        const r = n.data.word === 'system' ? 0 : 28 + Math.sqrt(idx) * 26;
        n.x = anchor.x + Math.cos(a) * r;
        n.y = anchor.y + Math.sin(a) * r;
        n.vx = 0;
        n.vy = 0;
      }
      this.#simTicks = this.#nodes.length > 450 ? 40 : 120;
      const warmup = this.#nodes.length > 450 ? 24 : 45;
      for (let i = 0; i < warmup; i++) this.#stepForce();
    }

    if (fit) this.fitToView();
  }

  #stepForce(): void {
    const nodes = this.#nodes;
    const n = nodes.length;
    if (n === 0) return;

    const systems = [...new Set(nodes.map((x) => x.data.system))].sort();
    const clusterRadius = Math.max(180, Math.min(420, systems.length * 36));
    const anchors = new Map<string, { x: number; y: number }>();
    systems.forEach((sys, i) => {
      const a = (i / Math.max(1, systems.length)) * Math.PI * 2 - Math.PI / 2;
      anchors.set(sys, { x: Math.cos(a) * clusterRadius, y: Math.sin(a) * clusterRadius });
    });

    // Grid-accelerated local repulsion (O(n) even on 1,000+ node workspaces)
    const cellSize = 140;
    const grid = new Map<string, SimNode[]>();
    for (const node of nodes) {
      const anchor = anchors.get(node.data.system);
      if (anchor) {
        node.vx += (anchor.x - node.x) * 0.016;
        node.vy += (anchor.y - node.y) * 0.016;
      }
      const gx = Math.floor(node.x / cellSize);
      const gy = Math.floor(node.y / cellSize);
      const key = `${gx},${gy}`;
      let bucket = grid.get(key);
      if (!bucket) {
        bucket = [];
        grid.set(key, bucket);
      }
      bucket.push(node);
    }

    const repulse = n > 400 ? 950 : 1850;
    for (const [key, bucket] of grid) {
      const [gxStr, gyStr] = key.split(',');
      const gx = Number(gxStr);
      const gy = Number(gyStr);
      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          const neighbor = grid.get(`${gx + ox},${gy + oy}`);
          if (!neighbor) continue;
          for (let i = 0; i < bucket.length; i++) {
            const a = bucket[i]!;
            const startJ = neighbor === bucket ? i + 1 : 0;
            for (let j = startJ; j < neighbor.length; j++) {
              const b = neighbor[j]!;
              if (neighbor !== bucket && a.data.identity >= b.data.identity) continue;
              let dx = b.x - a.x;
              let dy = b.y - a.y;
              let d2 = dx * dx + dy * dy;
              if (d2 > 42000) continue;
              if (d2 < 1) {
                dx = 0.5;
                dy = 0.5;
                d2 = 0.5;
              }
              const d = Math.sqrt(d2);
              const f = repulse / d2;
              const fx = (dx / d) * f;
              const fy = (dy / d) * f;
              a.vx -= fx;
              a.vy -= fy;
              b.vx += fx;
              b.vy += fy;
            }
          }
        }
      }
    }

    // Spring attraction along edges
    for (const e of this.#edges) {
      const a = this.#nodeMap.get(e.from);
      const b = this.#nodeMap.get(e.to);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.max(1, Math.sqrt(dx * dx + dy * dy));
      const target = e.kind === 'edge' ? 78 : 96;
      const k = e.kind === 'edge' ? 0.016 : 0.007;
      const f = (d - target) * k;
      const fx = (dx / d) * f;
      const fy = (dy / d) * f;
      a.vx += fx;
      a.vy += fy;
      b.vx -= fx;
      b.vy -= fy;
    }

    for (const node of nodes) {
      if (node === this.#dragNode) continue;
      node.vx *= 0.82;
      node.vy *= 0.82;
      node.x += Math.max(-18, Math.min(18, node.vx));
      node.y += Math.max(-18, Math.min(18, node.vy));
    }
  }

  #isVisible(node: GraphNodeView): boolean {
    if (this.#filterSystem && node.system !== this.#filterSystem) return false;
    if (this.#filterKind && node.kind !== this.#filterKind) return false;
    if (this.#filterBand && String(node.band) !== this.#filterBand) return false;
    if (this.#filterQuery) {
      const hay = `${node.identity} ${node.name} ${node.word} ${node.system} ${node.title ?? ''} ${node.says ?? ''}`.toLowerCase();
      if (!hay.includes(this.#filterQuery)) return false;
    }
    return true;
  }

  #nodeColor(node: GraphNodeView): string {
    if (this.#overlay.mode === 'consult' && this.#overlay.nodeRoles) {
      const role = this.#overlay.nodeRoles[node.identity];
      if (role) return ROLE_COLORS[role];
      return this.#dark ? '#334155' : '#cbd5e1';
    }
    if (this.#colorMode === 'role' && this.#overlay.nodeRoles?.[node.identity]) {
      return ROLE_COLORS[this.#overlay.nodeRoles[node.identity]!];
    }
    if (this.#colorMode === 'kind') return KIND_COLORS[node.kind] ?? '#64748b';
    if (this.#colorMode === 'band') return BAND_COLORS[node.band] ?? '#64748b';
    if (this.#colorMode === 'kb') {
      if (node.kbStatus === 'selected') return '#10b981';
      if (node.kbStatus === 'excluded') return '#f43f5e';
      return this.#dark ? '#475569' : '#94a3b8';
    }
    return this.#systemColors.get(node.system) ?? '#6366f1';
  }

  #nodeAlpha(node: GraphNodeView): number {
    if (this.#overlay.mode === 'build') {
      const inNodes = this.#overlay.highlightNodes?.has(node.identity) ?? false;
      const inBand = this.#overlay.highlightBands?.has(node.band) ?? false;
      return inNodes || inBand ? 1 : 0.12;
    }
    if (this.#overlay.mode === 'consult' && this.#overlay.nodeRoles) {
      return this.#overlay.nodeRoles[node.identity] ? 1 : 0.18;
    }
    if (this.#hoveredId) {
      if (node.identity === this.#hoveredId) return 1;
      const connected = this.#edges.some(
        (e) => (e.from === this.#hoveredId && e.to === node.identity) || (e.to === this.#hoveredId && e.from === node.identity),
      );
      return connected ? 0.95 : 0.25;
    }
    return 1;
  }

  #resize(): void {
    const parent = this.#canvas.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    this.#width = rect.width;
    this.#height = rect.height;
    const dpr = window.devicePixelRatio || 1;
    this.#canvas.width = Math.round(rect.width * dpr);
    this.#canvas.height = Math.round(rect.height * dpr);
    this.#ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  #screenToWorld(sx: number, sy: number): { x: number; y: number } {
    return { x: (sx - this.#panX) / this.#zoom, y: (sy - this.#panY) / this.#zoom };
  }

  #hitTest(sx: number, sy: number): SimNode | null {
    const { x, y } = this.#screenToWorld(sx, sy);
    for (let i = this.#nodes.length - 1; i >= 0; i--) {
      const n = this.#nodes[i]!;
      if (!this.#isVisible(n.data)) continue;
      const dx = x - n.x;
      const dy = y - n.y;
      const hit = Math.max(10, n.radius + 4 / this.#zoom);
      if (dx * dx + dy * dy <= hit * hit) return n;
    }
    return null;
  }

  #bindEvents(): void {
    const pos = (ev: MouseEvent) => {
      const r = this.#canvas.getBoundingClientRect();
      return { x: ev.clientX - r.left, y: ev.clientY - r.top };
    };

    this.#canvas.addEventListener('mousedown', (ev) => {
      const p = pos(ev);
      this.#dragStartX = p.x;
      this.#dragStartY = p.y;
      this.#moved = false;
      const hit = this.#hitTest(p.x, p.y);
      if (hit) {
        this.#dragNode = hit;
      } else {
        this.#draggingCanvas = true;
      }
    });

    window.addEventListener('mousemove', (ev) => {
      const p = pos(ev);
      if (this.#dragNode) {
        const w = this.#screenToWorld(p.x, p.y);
        if (Math.hypot(p.x - this.#dragStartX, p.y - this.#dragStartY) > 3) this.#moved = true;
        this.#dragNode.x = w.x;
        this.#dragNode.y = w.y;
        return;
      }
      if (this.#draggingCanvas) {
        const dx = p.x - this.#dragStartX;
        const dy = p.y - this.#dragStartY;
        if (Math.hypot(dx, dy) > 3) this.#moved = true;
        this.#panX += dx;
        this.#panY += dy;
        this.#dragStartX = p.x;
        this.#dragStartY = p.y;
        return;
      }

      const inside = p.x >= 0 && p.y >= 0 && p.x <= this.#width && p.y <= this.#height;
      if (!inside) {
        this.#hoveredId = null;
        this.#tooltip.style.display = 'none';
        return;
      }
      const hit = this.#hitTest(p.x, p.y);
      this.#hoveredId = hit?.data.identity ?? null;
      this.#canvas.style.cursor = hit ? 'pointer' : 'grab';
      if (hit) {
        const role = this.#overlay.nodeRoles?.[hit.data.identity];
        this.#tooltip.innerHTML =
          `<div style="font-weight:650">@${hit.data.word} ${hit.data.name}</div>` +
          `<div class="mono subtle" style="font-size:10.5px;margin:2px 0">${hit.data.system} · ${hit.data.kind} · band ${hit.data.band}${role ? ` · <strong>${role}</strong>` : ''}</div>` +
          (hit.data.says ? `<div class="muted" style="margin-top:3px">${hit.data.says.slice(0, 120)}</div>` : '') +
          `<div class="subtle" style="font-size:10px;margin-top:4px">Click to inspect · Double-click to seat consultation</div>`;
        this.#tooltip.style.display = 'block';
        this.#tooltip.style.left = `${Math.min(this.#width - 290, Math.max(8, p.x + 14))}px`;
        this.#tooltip.style.top = `${Math.min(this.#height - 110, Math.max(8, p.y + 14))}px`;
      } else {
        this.#tooltip.style.display = 'none';
      }
    });

    window.addEventListener('mouseup', () => {
      if (this.#dragNode && !this.#moved) {
        this.#selectedId = this.#dragNode.data.identity;
        this.#onSelect(this.#dragNode.data.identity);
      }
      this.#dragNode = null;
      this.#draggingCanvas = false;
    });

    this.#canvas.addEventListener('dblclick', (ev) => {
      const p = pos(ev);
      const hit = this.#hitTest(p.x, p.y);
      if (hit) this.#onSeat(hit.data.identity);
    });

    this.#canvas.addEventListener(
      'wheel',
      (ev) => {
        ev.preventDefault();
        const p = pos(ev);
        const factor = ev.deltaY < 0 ? 1.12 : 0.89;
        const wx = (p.x - this.#panX) / this.#zoom;
        const wy = (p.y - this.#panY) / this.#zoom;
        this.#zoom = Math.max(0.18, Math.min(4.2, this.#zoom * factor));
        this.#panX = p.x - wx * this.#zoom;
        this.#panY = p.y - wy * this.#zoom;
      },
      { passive: false },
    );
  }

  #loop = (): void => {
    if (this.#simTicks > 0 && this.#layout === 'force') {
      this.#stepForce();
      this.#simTicks--;
    }
    this.#pulsePhase = (this.#pulsePhase + 0.03) % (Math.PI * 2);
    this.#draw();
    this.#rafId = requestAnimationFrame(this.#loop);
  };

  #draw(): void {
    const ctx = this.#ctx;
    ctx.clearRect(0, 0, this.#width, this.#height);

    // Subtle dot grid
    ctx.save();
    const grid = 28 * this.#zoom;
    if (grid >= 10) {
      ctx.fillStyle = this.#dark ? 'rgba(148,163,184,0.10)' : 'rgba(15,23,42,0.07)';
      const ox = ((this.#panX % grid) + grid) % grid;
      const oy = ((this.#panY % grid) + grid) % grid;
      for (let x = ox; x < this.#width; x += grid) {
        for (let y = oy; y < this.#height; y += grid) {
          ctx.fillRect(x, y, 1.2, 1.2);
        }
      }
    }
    ctx.restore();

    ctx.save();
    ctx.translate(this.#panX, this.#panY);
    ctx.scale(this.#zoom, this.#zoom);

    // Draw concentric guide rings if in concentric mode
    if (this.#layout === 'concentric') {
      const ringLabels = ['Seat', 'Seeds (C0 / Σ)', 'Loaded & Rules', 'Applies & Pointers', 'Rest of Graph'];
      const radii = [44, 125, 240, 355, 495];
      ctx.save();
      ctx.strokeStyle = this.#dark ? 'rgba(148,163,184,0.16)' : 'rgba(15,23,42,0.10)';
      ctx.fillStyle = this.#dark ? 'rgba(148,163,184,0.45)' : 'rgba(15,23,42,0.38)';
      ctx.font = '10px ui-monospace, monospace';
      ctx.setLineDash([4, 4]);
      radii.forEach((r, idx) => {
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.stroke();
        if (idx > 0) ctx.fillText(ringLabels[idx]!, 6, -r + 12);
      });
      ctx.restore();
    }

    // Draw system cluster halos in force layout
    if (this.#layout === 'force' && this.#overlay.mode === 'none' && this.#graph) {
      const bySys = new Map<string, SimNode[]>();
      for (const n of this.#nodes) {
        if (!this.#isVisible(n.data)) continue;
        const list = bySys.get(n.data.system) ?? [];
        list.push(n);
        bySys.set(n.data.system, list);
      }
      ctx.save();
      for (const [sys, list] of bySys) {
        if (list.length < 2) continue;
        let cx = 0, cy = 0;
        for (const n of list) { cx += n.x; cy += n.y; }
        cx /= list.length;
        cy /= list.length;
        let maxR = 24;
        for (const n of list) maxR = Math.max(maxR, Math.hypot(n.x - cx, n.y - cy) + 22);
        const col = this.#systemColors.get(sys) ?? '#6366f1';
        ctx.beginPath();
        ctx.arc(cx, cy, Math.min(maxR, 210), 0, Math.PI * 2);
        ctx.fillStyle = col + (this.#dark ? '12' : '0d');
        ctx.fill();
        ctx.strokeStyle = col + (this.#dark ? '35' : '28');
        ctx.lineWidth = 1 / this.#zoom;
        ctx.stroke();
        if (this.#zoom > 0.35) {
          ctx.fillStyle = this.#dark ? 'rgba(226,232,240,0.55)' : 'rgba(30,41,59,0.5)';
          ctx.font = `600 ${Math.max(9, 11 / Math.sqrt(this.#zoom))}px system-ui, sans-serif`;
          ctx.textAlign = 'center';
          ctx.fillText(sys, cx, cy - Math.min(maxR, 210) - 5);
        }
      }
      ctx.restore();
    }

    // Draw edges
    const buildEdgeKinds = this.#overlay.mode === 'build' ? this.#overlay.highlightEdgeKinds : undefined;
    for (const e of this.#edges) {
      if (e.kind === 'edge' && !this.#showEdges) continue;
      if (e.kind === 'field-ref' && !this.#showFieldRefs) continue;
      if (this.#overlay.mode === 'build' && (!buildEdgeKinds || !buildEdgeKinds.has(e.kind))) continue;
      const a = this.#nodeMap.get(e.from);
      const b = this.#nodeMap.get(e.to);
      if (!a || !b || !this.#isVisible(a.data) || !this.#isVisible(b.data)) continue;

      const hovered = this.#hoveredId === e.from || this.#hoveredId === e.to || this.#selectedId === e.from || this.#selectedId === e.to;
      let alpha = this.#overlay.mode === 'consult' ? 0.08 : hovered ? 0.85 : e.kind === 'edge' ? 0.34 : 0.16;
      if (this.#hoveredId && !hovered) alpha *= 0.25;

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = e.condition
        ? '#f59e0b'
        : e.kind === 'field-ref'
          ? (this.#dark ? '#94a3b8' : '#64748b')
          : (this.#dark ? '#818cf8' : '#4f46e5');
      ctx.lineWidth = (hovered ? 1.8 : 1.0) / Math.sqrt(this.#zoom);
      if (e.kind === 'field-ref') ctx.setLineDash([3, 3]);
      else if (e.condition) ctx.setLineDash([6, 3]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();

      if (hovered && e.kind === 'edge') {
        const angle = Math.atan2(b.y - a.y, b.x - a.x);
        const ax = b.x - Math.cos(angle) * (b.radius + 4);
        const ay = b.y - Math.sin(angle) * (b.radius + 4);
        ctx.setLineDash([]);
        ctx.fillStyle = ctx.strokeStyle;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(ax - 7 * Math.cos(angle - 0.4), ay - 7 * Math.sin(angle - 0.4));
        ctx.lineTo(ax - 7 * Math.cos(angle + 0.4), ay - 7 * Math.sin(angle + 0.4));
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }

    // Draw active consultation edges + animated signal particles!
    if (this.#overlay.mode === 'consult') {
      const t = (this.#pulsePhase / (Math.PI * 2)) % 1;
      for (const ae of this.#overlay.activeEdges ?? []) {
        const a = this.#nodeMap.get(ae.from);
        const b = this.#nodeMap.get(ae.to);
        if (!a || !b) continue;
        ctx.save();
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2.2 / Math.sqrt(this.#zoom);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();

        // Moving signal pulse dot
        const px = a.x + (b.x - a.x) * t;
        const py = a.y + (b.y - a.y) * t;
        ctx.fillStyle = '#e0f2fe';
        ctx.beginPath();
        ctx.arc(px, py, 3.2 / Math.sqrt(this.#zoom), 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      for (const ge of this.#overlay.gatedEdges ?? []) {
        const a = this.#nodeMap.get(ge.from);
        const b = this.#nodeMap.get(ge.to);
        if (!a || !b) continue;
        ctx.save();
        ctx.strokeStyle = '#fb7185';
        ctx.lineWidth = 1.6 / Math.sqrt(this.#zoom);
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        ctx.restore();
      }
    }

    // Draw nodes
    for (const node of this.#nodes) {
      if (!this.#isVisible(node.data)) continue;
      const color = this.#nodeColor(node.data);
      const alpha = this.#nodeAlpha(node.data);
      const isSelected = node.data.identity === this.#selectedId;
      const isHovered = node.data.identity === this.#hoveredId;
      const role = this.#overlay.nodeRoles?.[node.data.identity];

      ctx.save();
      ctx.globalAlpha = alpha;

      // Animated pulse halo for Seat or Blocking Rule during consultation
      if (role === 'seat' || role === 'rule') {
        const pulse = Math.sin(this.#pulsePhase) * 0.5 + 0.5;
        ctx.beginPath();
        ctx.arc(node.x, node.y, node.radius + 5 + pulse * 6, 0, Math.PI * 2);
        ctx.strokeStyle = role === 'seat' ? '#6366f1' : '#ef4444';
        ctx.globalAlpha = alpha * (0.6 - pulse * 0.45);
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.globalAlpha = alpha;
      }

      // Draw shape by word/kind
      ctx.fillStyle = color;
      ctx.beginPath();
      if (node.data.word === 'system' || node.data.word === 'workspace') {
        // Hexagon
        for (let k = 0; k < 6; k++) {
          const ang = (k * Math.PI) / 3 - Math.PI / 6;
          const vx = node.x + Math.cos(ang) * node.radius;
          const vy = node.y + Math.sin(ang) * node.radius;
          if (k === 0) ctx.moveTo(vx, vy);
          else ctx.lineTo(vx, vy);
        }
        ctx.closePath();
      } else if (node.data.word === 'decision') {
        // Diamond
        const r = node.radius * 1.15;
        ctx.moveTo(node.x, node.y - r);
        ctx.lineTo(node.x + r, node.y);
        ctx.lineTo(node.x, node.y + r);
        ctx.lineTo(node.x - r, node.y);
        ctx.closePath();
      } else if (node.data.word === 'playbook') {
        // Rounded square
        const s = node.radius * 1.65;
        ctx.roundRect(node.x - s / 2, node.y - s / 2, s, s, 3);
      } else {
        ctx.arc(node.x, node.y, node.radius, 0, Math.PI * 2);
      }
      ctx.fill();

      // Stroke ring
      ctx.strokeStyle = isSelected
        ? '#ffffff'
        : isHovered
          ? (this.#dark ? '#f8fafc' : '#0f172a')
          : (this.#dark ? '#0f172a' : '#ffffff');
      ctx.lineWidth = isSelected ? 2.8 : isHovered ? 2.2 : 1.4;
      ctx.stroke();

      if (isSelected) {
        ctx.beginPath();
        ctx.arc(node.x, node.y, node.radius + 4, 0, Math.PI * 2);
        ctx.strokeStyle = '#6366f1';
        ctx.lineWidth = 1.8;
        ctx.stroke();
      }

      // Labels
      const important =
        isSelected ||
        isHovered ||
        role === 'seat' ||
        role === 'rule' ||
        role === 'cell' ||
        node.data.word === 'workspace' ||
        node.data.word === 'system' ||
        node.data.word === 'plan';
      if (this.#showLabels && (important || this.#zoom > 0.78 || (this.#overlay.mode === 'consult' && role !== undefined))) {
        ctx.fillStyle = this.#dark ? '#e5e7eb' : '#111827';
        ctx.font = `${important ? '600' : '400'} ${Math.max(8.5, 10.5 / Math.pow(this.#zoom, 0.35))}px system-ui, sans-serif`;
        ctx.textAlign = 'center';
        const label = node.data.name.length > 26 ? `${node.data.name.slice(0, 24)}…` : node.data.name;
        ctx.fillText(label, node.x, node.y + node.radius + 11);
      }
      ctx.restore();
    }

    ctx.restore();
  }
}
