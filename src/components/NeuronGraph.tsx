import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Crosshair,
  ExternalLink,
  FilePlus2,
  Folder,
  Maximize2,
  Minus,
  Plus,
  Settings2,
} from 'lucide-react';
import type { GraphEdge, GraphNode } from '@shared/types';
import { PARA_COLORS } from '@shared/wikilinks';
import {
  buildObsidianGraphData,
  computeLabelOpacity,
  DEFAULT_GLOBAL_GRAPH_SETTINGS,
  DEFAULT_LOCAL_GRAPH_SETTINGS,
  type ObsidianGraphNode,
  type ObsidianGraphSettings,
} from '@/utils/graphSettings';

export interface NeuronGraphProps {
  nodes: GraphNode[];
  edges: GraphEdge[];
  activeNoteId?: string | null;
  mode: 'local' | 'full';
  settings?: ObsidianGraphSettings;
  isAnimating?: boolean;
  onAnimationEnd?: () => void;
  onSelectNote: (noteId: string) => void;
  onCreateGhostNote: (title: string) => void;
  onSelectTag?: (tag: string) => void;
  onExpandFull?: () => void;
  settingsOpen?: boolean;
  onToggleSettings?: () => void;
  settingsPanel?: React.ReactNode;
  className?: string;
}

interface SimNode {
  data: ObsidianGraphNode;
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
}

interface SimEdge {
  source: SimNode;
  target: SimNode;
  type: GraphEdge['type'];
  label?: string;
}

const MIN_SCALE = 0.22;
const MAX_SCALE = 4.2;

const OBSIDIAN_PALETTE = {
  dark: {
    bg: '#1e1e1e',
    nodeDefault: '#a1a1aa',
    nodeActive: '#a882ff',
    nodeHover: '#a882ff',
    nodeGhostFill: '#3f3f46',
    nodeGhostStroke: '#71717a',
    nodeTag: '#4ade80',
    edgeDefault: 'rgba(255, 255, 255, 0.16)',
    edgeFolder: 'rgba(255, 255, 255, 0.08)',
    edgeHighlight: 'rgba(168, 130, 255, 0.85)',
    edgeDimmed: 'rgba(255, 255, 255, 0.04)',
    labelDefault: '#bababa',
    labelStrong: '#f4f4f5',
    ringActive: 'rgba(168, 130, 255, 0.7)',
    ringHover: 'rgba(255, 255, 255, 0.85)',
  },
  light: {
    bg: '#f7f7f8',
    nodeDefault: '#71717a',
    nodeActive: '#7c3aed',
    nodeHover: '#7c3aed',
    nodeGhostFill: '#d4d4d8',
    nodeGhostStroke: '#a1a1aa',
    nodeTag: '#16a34a',
    edgeDefault: 'rgba(15, 23, 42, 0.16)',
    edgeFolder: 'rgba(15, 23, 42, 0.08)',
    edgeHighlight: 'rgba(124, 58, 237, 0.82)',
    edgeDimmed: 'rgba(15, 23, 42, 0.04)',
    labelDefault: '#52525b',
    labelStrong: '#18181b',
    ringActive: 'rgba(124, 58, 237, 0.65)',
    ringHover: 'rgba(24, 24, 27, 0.65)',
  },
} as const;

export function NeuronGraph({
  nodes,
  edges,
  activeNoteId,
  mode,
  settings: providedSettings,
  isAnimating = false,
  onAnimationEnd,
  onSelectNote,
  onCreateGhostNote,
  onSelectTag,
  onExpandFull,
  settingsOpen = false,
  onToggleSettings,
  settingsPanel,
  className,
}: NeuronGraphProps) {
  const settings =
    providedSettings ??
    (mode === 'local' ? DEFAULT_LOCAL_GRAPH_SETTINGS : DEFAULT_GLOBAL_GRAPH_SETTINGS);

  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [hoveredNode, setHoveredNode] = useState<ObsidianGraphNode | null>(null);
  const [selectedMobileNode, setSelectedMobileNode] = useState<ObsidianGraphNode | null>(null);
  const [isDark, setIsDark] = useState(true);
  const [animRevealCount, setAnimRevealCount] = useState<number | null>(null);

  const transformRef = useRef({ x: 0, y: 0, scale: 1 });
  const simNodesRef = useRef<SimNode[]>([]);
  const simEdgesRef = useRef<SimEdge[]>([]);
  const hoveredIdRef = useRef<string | null>(null);
  const selectedMobileNodeIdRef = useRef<string | null>(null);
  const draggingNodeIdRef = useRef<string | null>(null);
  const isPanningRef = useRef(false);
  const lastPointerRef = useRef({ x: 0, y: 0 });
  const pointerDownPosRef = useRef({ x: 0, y: 0 });
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchStateRef = useRef<{ dist: number; midX: number; midY: number } | null>(null);
  const wasPinchingRef = useRef(false);
  const energyRef = useRef(1.0);
  const coolingRef = useRef(1.0);
  const wakeRef = useRef<() => void>(() => {});
  const lastTapRef = useRef<{ id: string; time: number } | null>(null);
  const reducedMotionRef = useRef(false);
  const onAnimationEndRef = useRef(onAnimationEnd);

  const adjacencyRef = useRef<Map<string, Set<string>>>(new Map());
  const activeNoteIdRef = useRef<string | null | undefined>(activeNoteId);
  const isDarkRef = useRef(isDark);
  const settingsRef = useRef<ObsidianGraphSettings>(settings);

  useEffect(() => {
    onAnimationEndRef.current = onAnimationEnd;
  }, [onAnimationEnd]);

  // Track app dark/light theme cleanly
  useEffect(() => {
    const checkTheme = () => {
      const attr = document.documentElement.getAttribute('data-theme');
      if (attr === 'dark') {
        setIsDark(true);
      } else if (attr === 'light') {
        setIsDark(false);
      } else {
        setIsDark(window.matchMedia('(prefers-color-scheme: dark)').matches);
      }
    };
    checkTheme();
    const obs = new MutationObserver(checkTheme);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', checkTheme);
    return () => {
      obs.disconnect();
      mq.removeEventListener('change', checkTheme);
    };
  }, []);

  // Build Obsidian-filtered graph dataset
  const fullGraphData = useMemo(
    () => buildObsidianGraphData(nodes, edges, mode, activeNoteId, settings),
    [nodes, edges, mode, activeNoteId, settings],
  );

  // Chronological time-lapse growth playback (Obsidian "Animate" button)
  const chronologicalIds = useMemo(() => {
    return [...fullGraphData.visibleNodes]
      .sort((a, b) => {
        if (Boolean(a.is_tag) !== Boolean(b.is_tag)) return a.is_tag ? 1 : -1;
        return (a.updated_at || Number.MAX_SAFE_INTEGER) - (b.updated_at || Number.MAX_SAFE_INTEGER);
      })
      .map((n) => n.id);
  }, [fullGraphData.visibleNodes]);

  useEffect(() => {
    if (!isAnimating) {
      setAnimRevealCount(null);
      return;
    }
    const total = chronologicalIds.length;
    if (total === 0) {
      onAnimationEndRef.current?.();
      return;
    }
    let current = 1;
    setAnimRevealCount(current);
    const stepMs = Math.max(45, Math.min(260, Math.floor(3800 / Math.max(total, 1))));
    const timer = window.setInterval(() => {
      current += 1;
      if (current >= total) {
        window.clearInterval(timer);
        setAnimRevealCount(null);
        onAnimationEndRef.current?.();
        return;
      }
      setAnimRevealCount(current);
    }, stepMs);
    return () => window.clearInterval(timer);
  }, [isAnimating, chronologicalIds.length]);

  const { visibleNodes, displayEdges, adjacency } = useMemo(() => {
    if (animRevealCount === null || animRevealCount >= chronologicalIds.length) {
      return fullGraphData;
    }
    const allowed = new Set(chronologicalIds.slice(0, animRevealCount));
    const slicedNodes = fullGraphData.visibleNodes.filter((n) => allowed.has(n.id));
    const slicedEdges = fullGraphData.displayEdges.filter(
      (e) => allowed.has(e.source) && allowed.has(e.target),
    );
    const slicedAdj = new Map<string, Set<string>>();
    for (const e of slicedEdges) {
      let s = slicedAdj.get(e.source);
      if (!s) {
        s = new Set();
        slicedAdj.set(e.source, s);
      }
      s.add(e.target);
      let t = slicedAdj.get(e.target);
      if (!t) {
        t = new Set();
        slicedAdj.set(e.target, t);
      }
      t.add(e.source);
    }
    return { visibleNodes: slicedNodes, displayEdges: slicedEdges, adjacency: slicedAdj };
  }, [fullGraphData, animRevealCount, chronologicalIds]);

  // Keep refs synced without recreating the canvas loop
  useEffect(() => {
    const prev = settingsRef.current;
    const physicsChanged =
      prev.centerForce !== settings.centerForce ||
      prev.repelForce !== settings.repelForce ||
      prev.linkForce !== settings.linkForce ||
      prev.linkDistance !== settings.linkDistance;
    settingsRef.current = settings;
    adjacencyRef.current = adjacency;
    activeNoteIdRef.current = activeNoteId;
    isDarkRef.current = isDark;
    if (physicsChanged) {
      energyRef.current = Math.max(energyRef.current, 0.75);
      coolingRef.current = 1.0;
    }
    // Update radii cleanly without reheating physics when only nodeSize changes
    if (prev.nodeSize !== settings.nodeSize) {
      for (const s of simNodesRef.current) {
        const isCenter = s.data.id === activeNoteId;
        const baseRadius = s.data.is_ghost
          ? 4.0
          : s.data.is_tag
            ? 4.4
            : Math.min(
                11.5,
                4.2 + Math.sqrt(Math.max(s.data.link_count, 0)) * 1.65 + (isCenter ? 1.4 : 0),
              );
        s.radius = baseRadius * settings.nodeSize;
      }
    }
    wakeRef.current();
  }, [adjacency, activeNoteId, isDark, settings]);

  // Sync simulation nodes & edges in place so existing positions/drags remain smooth
  useEffect(() => {
    const prevById = new Map(simNodesRef.current.map((s) => [s.data.id, s]));
    const visibleById = new Map(visibleNodes.map((n) => [n.id, n]));
    const count = Math.max(visibleNodes.length, 1);
    const spread = mode === 'local' ? 76 : Math.min(240, 75 + Math.sqrt(count) * 30);
    const nodeSize = settingsRef.current.nodeSize;

    const nextSimNodes: SimNode[] = visibleNodes.map((n, idx) => {
      const existing = prevById.get(n.id);
      const isCenter = n.id === activeNoteId;
      const baseRadius = n.is_ghost
        ? 4.0
        : n.is_tag
          ? 4.4
          : Math.min(11.5, 4.2 + Math.sqrt(Math.max(n.link_count, 0)) * 1.65 + (isCenter ? 1.4 : 0));
      const radius = baseRadius * nodeSize;

      if (existing) {
        existing.data = n;
        existing.radius = radius;
        return existing;
      }

      const angle = (idx / count) * Math.PI * 2;
      const dist = isCenter ? 0 : spread * (0.4 + ((idx * 41) % 100) / 160);
      return {
        data: n,
        x: Math.cos(angle) * dist,
        y: Math.sin(angle) * dist,
        vx: 0,
        vy: 0,
        radius,
      };
    });

    const simMap = new Map(nextSimNodes.map((s) => [s.data.id, s]));
    const nextSimEdges: SimEdge[] = [];
    for (const e of displayEdges) {
      const s = simMap.get(e.source);
      const t = simMap.get(e.target);
      if (s && t) {
        nextSimEdges.push({
          source: s,
          target: t,
          type: e.type,
          label: e.label,
        });
      }
    }

    simNodesRef.current = nextSimNodes;
    simEdgesRef.current = nextSimEdges;

    if (draggingNodeIdRef.current && !visibleById.has(draggingNodeIdRef.current)) {
      draggingNodeIdRef.current = null;
    }
    if (hoveredIdRef.current && !visibleById.has(hoveredIdRef.current)) {
      hoveredIdRef.current = null;
      setHoveredNode(null);
    } else if (hoveredIdRef.current) {
      const updated = visibleById.get(hoveredIdRef.current) ?? null;
      if (updated) {
        setHoveredNode((prev) =>
          prev && prev.id === updated.id && prev !== updated ? updated : prev,
        );
      }
    }
    if (selectedMobileNodeIdRef.current && !visibleById.has(selectedMobileNodeIdRef.current)) {
      selectedMobileNodeIdRef.current = null;
      setSelectedMobileNode(null);
    } else if (selectedMobileNodeIdRef.current) {
      const updated = visibleById.get(selectedMobileNodeIdRef.current) ?? null;
      if (updated) {
        setSelectedMobileNode((prev) =>
          prev && prev.id === updated.id && prev !== updated ? updated : prev,
        );
      }
    }

    energyRef.current = 1.0;
    coolingRef.current = 1.0;
    wakeRef.current();
  }, [visibleNodes, displayEdges, activeNoteId, mode]);

  const zoomBy = useCallback((factor: number) => {
    const prev = transformRef.current.scale;
    const next = Math.min(Math.max(prev * factor, MIN_SCALE), MAX_SCALE);
    transformRef.current.scale = next;
    wakeRef.current();
  }, []);

  const fitView = useCallback(() => {
    const sNodes = simNodesRef.current;
    const container = containerRef.current;
    if (!container || sNodes.length === 0) {
      transformRef.current = { x: 0, y: 0, scale: 1 };
      wakeRef.current();
      return;
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const n of sNodes) {
      if (n.x < minX) minX = n.x;
      if (n.x > maxX) maxX = n.x;
      if (n.y < minY) minY = n.y;
      if (n.y > maxY) maxY = n.y;
    }
    const graphW = Math.max(80, maxX - minX + 90);
    const graphH = Math.max(80, maxY - minY + 90);
    const pad = mode === 'local' ? 0.78 : 0.84;
    const viewW = container.clientWidth || 300;
    const viewH = container.clientHeight || 240;
    const nextScale = Math.min(
      Math.max(Math.min((viewW * pad) / graphW, (viewH * pad) / graphH), MIN_SCALE),
      mode === 'local' ? 1.45 : 1.8,
    );
    const midX = (minX + maxX) / 2;
    const midY = (minY + maxY) / 2;
    transformRef.current = {
      x: -midX * nextScale,
      y: -midY * nextScale,
      scale: nextScale,
    };
    wakeRef.current();
  }, [mode]);

  // Persistent High-DPI Canvas 2D Simulation & Obsidian Rendering Loop
  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let width = container.clientWidth || 280;
    let height = container.clientHeight || 240;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    let rafId: number | null = null;
    let disposed = false;

    const reducedMotionMq = window.matchMedia('(prefers-reduced-motion: reduce)');
    reducedMotionRef.current = reducedMotionMq.matches;

    const resize = () => {
      width = container.clientWidth || 280;
      height = container.clientHeight || 240;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      wake();
    };

    const stepPhysics = () => {
      const sNodes = simNodesRef.current;
      const sEdges = simEdgesRef.current;
      const nCount = sNodes.length;
      if (nCount === 0) return 0;

      const curSettings = settingsRef.current;
      const activeId = activeNoteIdRef.current;
      const dragId = draggingNodeIdRef.current;

      const repulsion = (mode === 'local' ? 1900 : 2800) * curSettings.repelForce;
      const springLen = curSettings.linkDistance;
      const baseStiffness = 0.055 * curSettings.linkForce;
      const gravity = (mode === 'local' ? 0.042 : 0.024) * curSettings.centerForce;
      const cutoff = mode === 'local' ? 360 : 540;
      const cutoffSq = cutoff * cutoff;
      const cooling = dragId !== null ? 1.0 : coolingRef.current;

      // 1. Pairwise Coulomb repulsion
      for (let i = 0; i < nCount; i++) {
        const a = sNodes[i];
        for (let j = i + 1; j < nCount; j++) {
          const b = sNodes[j];
          let dx = b.x - a.x;
          let dy = b.y - a.y;
          let distSq = dx * dx + dy * dy;
          if (distSq > cutoffSq) continue;
          if (distSq < 1) {
            dx = ((i * 17 + j * 31) % 7) - 3 || 1;
            dy = ((i * 13 + j * 29) % 7) - 3 || -1;
            distSq = dx * dx + dy * dy;
          }
          const rawForce = repulsion / distSq;
          if (rawForce < 0.008) continue;
          const force = Math.min(rawForce, 20) * cooling;
          const dist = Math.sqrt(distSq);
          const fx = (dx / dist) * force;
          const fy = (dy / dist) * force;
          a.vx -= fx;
          a.vy -= fy;
          b.vx += fx;
          b.vy += fy;
        }
      }

      // 2. Hooke spring attraction along edges
      for (const e of sEdges) {
        const dx = e.target.x - e.source.x;
        const dy = e.target.y - e.source.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const targetDist = e.type === 'folder' ? springLen * 1.25 : springLen;
        const stiffness = (e.type === 'folder' ? baseStiffness * 0.45 : baseStiffness) * cooling;
        const displacement = dist - targetDist;
        if (Math.abs(displacement) < 0.2) continue;
        const fx = (dx / dist) * displacement * stiffness;
        const fy = (dy / dist) * displacement * stiffness;
        e.source.vx += fx;
        e.source.vy += fy;
        e.target.vx -= fx;
        e.target.vy -= fy;
      }

      // 3. Center pull & velocity integration
      let totalKinetic = 0;
      for (const node of sNodes) {
        if (dragId === node.data.id) {
          node.vx = 0;
          node.vy = 0;
          continue;
        }
        const pull =
          (mode === 'local' && node.data.id === activeId ? gravity * 3.8 : gravity) * cooling;
        node.vx -= node.x * pull;
        node.vy -= node.y * pull;

        node.vx *= 0.8;
        node.vy *= 0.8;

        const speed = Math.sqrt(node.vx * node.vx + node.vy * node.vy);
        if (speed < 0.004) {
          node.vx = 0;
          node.vy = 0;
          continue;
        }
        if (speed > 16) {
          node.vx = (node.vx / speed) * 16;
          node.vy = (node.vy / speed) * 16;
        }
        node.x += node.vx;
        node.y += node.vy;
        totalKinetic += speed;
      }

      if (dragId === null) {
        coolingRef.current = Math.max(0, coolingRef.current * 0.985);
      }

      return totalKinetic / nCount;
    };

    const draw = () => {
      const dark = isDarkRef.current;
      const palette = dark ? OBSIDIAN_PALETTE.dark : OBSIDIAN_PALETTE.light;
      const activeId = activeNoteIdRef.current;
      const adjacency = adjacencyRef.current;
      const curSettings = settingsRef.current;

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // Clean flat Obsidian background
      ctx.fillStyle = palette.bg;
      ctx.fillRect(0, 0, width, height);

      const { x: panX, y: panY, scale } = transformRef.current;
      ctx.translate(width / 2 + panX, height / 2 + panY);
      ctx.scale(scale, scale);

      const focusId = hoveredIdRef.current;
      const focusNeighbors = focusId ? adjacency.get(focusId) ?? new Set<string>() : null;

      // 1. Crisp straight Obsidian edges (optionally with arrowheads)
      const baseLineWidth = (1.0 / Math.max(0.65, Math.sqrt(scale))) * curSettings.linkThickness;
      for (const edge of simEdgesRef.current) {
        const isHighlighted =
          !focusId ||
          edge.source.data.id === focusId ||
          edge.target.data.id === focusId;

        const sx = edge.source.x;
        const sy = edge.source.y;
        const tx = edge.target.x;
        const ty = edge.target.y;

        ctx.save();
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.lineTo(tx, ty);

        if (edge.type === 'folder') {
          ctx.setLineDash([2.5, 3.5]);
          ctx.lineWidth = Math.max(0.6, baseLineWidth * 0.8);
          ctx.strokeStyle =
            focusId && !isHighlighted
              ? palette.edgeDimmed
              : focusId
                ? palette.edgeHighlight
                : palette.edgeFolder;
        } else {
          ctx.lineWidth = focusId && isHighlighted ? baseLineWidth * 1.35 : baseLineWidth;
          ctx.strokeStyle =
            focusId && !isHighlighted
              ? palette.edgeDimmed
              : focusId
                ? palette.edgeHighlight
                : palette.edgeDefault;
        }
        ctx.stroke();

        // Optional Obsidian directional arrows on wikilink/tag edges
        if (curSettings.showArrows && edge.type !== 'folder') {
          const dx = tx - sx;
          const dy = ty - sy;
          const dist = Math.hypot(dx, dy);
          const targetR = edge.target.radius + 2.5;
          if (dist > targetR + 6) {
            const ux = dx / dist;
            const uy = dy / dist;
            const tipX = tx - ux * targetR;
            const tipY = ty - uy * targetR;
            const arrowLen = Math.max(4.5, 5.5 * Math.sqrt(curSettings.linkThickness));
            const arrowHalfW = arrowLen * 0.45;
            const baseX = tipX - ux * arrowLen;
            const baseY = tipY - uy * arrowLen;
            ctx.beginPath();
            ctx.moveTo(tipX, tipY);
            ctx.lineTo(baseX - uy * arrowHalfW, baseY + ux * arrowHalfW);
            ctx.lineTo(baseX + uy * arrowHalfW, baseY - ux * arrowHalfW);
            ctx.closePath();
            ctx.fillStyle = ctx.strokeStyle;
            ctx.fill();
          }
        }
        ctx.restore();
      }

      // 2. Crisp flat Obsidian nodes
      const labelQueue: Array<{
        node: SimNode;
        isEmphasized: boolean;
        dimmed: boolean;
        opacity: number;
      }> = [];

      for (const node of simNodesRef.current) {
        const isActive = node.data.id === activeId;
        const isHovered = node.data.id === focusId;
        const isNeighbor = Boolean(focusNeighbors?.has(node.data.id));
        const dimmed = Boolean(focusId && !isHovered && !isNeighbor);

        let fillColor: string;
        if (isHovered) {
          fillColor = palette.nodeHover;
        } else if (node.data.is_ghost) {
          fillColor = palette.nodeGhostFill;
        } else if (node.data.is_tag) {
          fillColor = palette.nodeTag;
        } else if (curSettings.colorByPara) {
          fillColor = PARA_COLORS[node.data.para_category]?.fill ?? palette.nodeDefault;
        } else if (isActive) {
          fillColor = palette.nodeActive;
        } else {
          fillColor = palette.nodeDefault;
        }

        ctx.save();
        ctx.globalAlpha = dimmed ? 0.16 : 1;

        // Subtle crisp outline ring for active or hovered node
        if (isActive || isHovered) {
          ctx.beginPath();
          ctx.arc(node.x, node.y, node.radius + 2.4 / Math.max(0.75, Math.sqrt(scale)), 0, Math.PI * 2);
          ctx.strokeStyle = isHovered ? palette.ringHover : palette.ringActive;
          ctx.lineWidth = 1.4 / Math.max(0.75, Math.sqrt(scale));
          ctx.stroke();
        }

        // Flat Obsidian node circle
        ctx.beginPath();
        ctx.arc(node.x, node.y, node.radius, 0, Math.PI * 2);
        ctx.fillStyle = fillColor;
        ctx.fill();

        if (node.data.is_ghost) {
          ctx.strokeStyle = palette.nodeGhostStroke;
          ctx.lineWidth = 1 / Math.max(0.75, Math.sqrt(scale));
          ctx.stroke();
        }

        ctx.restore();

        // Queue labels to draw cleanly on top of all nodes
        const isEmphasized = isHovered || isActive || isNeighbor;
        const opacity = computeLabelOpacity(
          scale,
          curSettings.textFadeThreshold,
          isEmphasized,
          mode === 'local',
        );
        if (opacity > 0.03) {
          labelQueue.push({ node, isEmphasized, dimmed, opacity });
        }
      }

      // 3. Draw crisp Obsidian node labels on top
      const fontSize = Math.max(9.5, Math.min(12.5, 11 / Math.pow(scale, 0.25)));
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';

      for (const item of labelQueue) {
        const { node, isEmphasized, dimmed, opacity } = item;
        const isHovered = node.data.id === focusId;
        const isActive = node.data.id === activeId;
        const maxLen = isHovered ? 44 : 26;
        const label =
          node.data.title.length > maxLen
            ? `${node.data.title.slice(0, maxLen - 1).trimEnd()}…`
            : node.data.title;

        ctx.save();
        ctx.globalAlpha = dimmed ? 0.12 : opacity;
        ctx.font = `${isHovered || isActive ? '600' : '400'} ${fontSize}px Inter, system-ui, -apple-system, sans-serif`;
        ctx.fillStyle = isHovered || isActive || isEmphasized ? palette.labelStrong : palette.labelDefault;
        ctx.fillText(label, node.x, node.y + node.radius + 4 / Math.max(0.7, Math.sqrt(scale)));
        ctx.restore();
      }

      ctx.restore();
    };

    const tick = () => {
      if (disposed) return;
      rafId = null;

      const isDragging = draggingNodeIdRef.current !== null;
      const physicsActive = (energyRef.current > 0.035 && coolingRef.current > 0.035) || isDragging;
      if (physicsActive) {
        const steps = reducedMotionRef.current ? 4 : 1;
        let avgSpeed = 0;
        for (let i = 0; i < steps; i++) {
          avgSpeed = stepPhysics();
        }
        energyRef.current = isDragging ? 0.5 : Math.max(avgSpeed, energyRef.current * 0.92);
        if (avgSpeed < 0.035 && !isDragging) {
          energyRef.current = Math.min(energyRef.current, avgSpeed);
        }
      }

      draw();

      const stillPhysics =
        (energyRef.current > 0.035 && coolingRef.current > 0.035) ||
        draggingNodeIdRef.current !== null;
      if (stillPhysics) {
        rafId = requestAnimationFrame(tick);
      }
    };

    const wake = () => {
      if (disposed || rafId !== null) return;
      rafId = requestAnimationFrame(tick);
    };
    wakeRef.current = wake;

    const onNativeWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const cx = rect.width / 2;
      const cy = rect.height / 2;
      const { x: panX, y: panY, scale: prevScale } = transformRef.current;
      const worldX = (sx - cx - panX) / prevScale;
      const worldY = (sy - cy - panY) / prevScale;
      const zoomFactor = e.deltaY < 0 ? 1.12 : 0.89;
      const nextScale = Math.min(Math.max(prevScale * zoomFactor, MIN_SCALE), MAX_SCALE);
      transformRef.current.scale = nextScale;
      transformRef.current.x = sx - cx - worldX * nextScale;
      transformRef.current.y = sy - cy - worldY * nextScale;
      wake();
    };

    const onReducedMotionChange = (e: MediaQueryListEvent) => {
      reducedMotionRef.current = e.matches;
      wake();
    };

    canvas.addEventListener('wheel', onNativeWheel, { passive: false });
    reducedMotionMq.addEventListener('change', onReducedMotionChange);

    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(container);

    return () => {
      disposed = true;
      ro.disconnect();
      canvas.removeEventListener('wheel', onNativeWheel);
      reducedMotionMq.removeEventListener('change', onReducedMotionChange);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [mode]);

  const screenToWorld = (clientX: number, clientY: number) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    const { x: panX, y: panY, scale } = transformRef.current;
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    return {
      x: (sx - rect.width / 2 - panX) / scale,
      y: (sy - rect.height / 2 - panY) / scale,
    };
  };

  const hitTestNode = (worldX: number, worldY: number): SimNode | null => {
    const hitPad = 7 / transformRef.current.scale;
    for (let i = simNodesRef.current.length - 1; i >= 0; i--) {
      const node = simNodesRef.current[i];
      const dx = worldX - node.x;
      const dy = worldY - node.y;
      const r = node.radius + hitPad;
      if (dx * dx + dy * dy <= r * r) {
        return node;
      }
    }
    return null;
  };

  const activateNode = (node: ObsidianGraphNode) => {
    if (node.is_tag) {
      onSelectTag?.(node.title);
      return;
    }
    if (node.is_ghost) {
      onCreateGhostNote(node.title);
    } else {
      onSelectNote(node.id);
    }
  };

  const getPinchMetrics = () => {
    const pts = Array.from(activePointersRef.current.values());
    if (pts.length < 2) return null;
    const [a, b] = pts;
    return {
      dist: Math.hypot(a.x - b.x, a.y - b.y),
      midX: (a.x + b.x) / 2,
      midY: (a.y + b.y) / 2,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore unsupported pointer capture
    }

    if (activePointersRef.current.size >= 2) {
      wasPinchingRef.current = true;
      draggingNodeIdRef.current = null;
      isPanningRef.current = false;
      pinchStateRef.current = getPinchMetrics();
      return;
    }

    wasPinchingRef.current = false;
    pinchStateRef.current = null;
    const world = screenToWorld(e.clientX, e.clientY);
    const hit = hitTestNode(world.x, world.y);
    pointerDownPosRef.current = { x: e.clientX, y: e.clientY };
    lastPointerRef.current = { x: e.clientX, y: e.clientY };

    if (hit) {
      draggingNodeIdRef.current = hit.data.id;
      coolingRef.current = 1.0;
      wakeRef.current();
    } else {
      isPanningRef.current = true;
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (activePointersRef.current.has(e.pointerId)) {
      activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    if (activePointersRef.current.size >= 2) {
      const next = getPinchMetrics();
      const prev = pinchStateRef.current;
      const rect = canvasRef.current?.getBoundingClientRect();
      if (next && prev && prev.dist > 0 && next.dist > 0 && rect) {
        const cx = rect.width / 2;
        const cy = rect.height / 2;
        const prevMidX = prev.midX - rect.left;
        const prevMidY = prev.midY - rect.top;
        const curMidX = next.midX - rect.left;
        const curMidY = next.midY - rect.top;
        const { x: panX, y: panY, scale: prevScale } = transformRef.current;
        const worldX = (prevMidX - cx - panX) / prevScale;
        const worldY = (prevMidY - cy - panY) / prevScale;
        const nextScale = Math.min(
          Math.max(prevScale * (next.dist / prev.dist), MIN_SCALE),
          MAX_SCALE,
        );
        transformRef.current.scale = nextScale;
        transformRef.current.x = curMidX - cx - worldX * nextScale;
        transformRef.current.y = curMidY - cy - worldY * nextScale;
        wakeRef.current();
      }
      pinchStateRef.current = next;
      return;
    }

    const world = screenToWorld(e.clientX, e.clientY);

    if (draggingNodeIdRef.current) {
      const dragged = simNodesRef.current.find((s) => s.data.id === draggingNodeIdRef.current);
      if (dragged) {
        dragged.x = world.x;
        dragged.y = world.y;
        dragged.vx = 0;
        dragged.vy = 0;
        energyRef.current = 0.5;
        coolingRef.current = 1.0;
        wakeRef.current();
      } else {
        draggingNodeIdRef.current = null;
      }
      return;
    }

    if (isPanningRef.current) {
      const dx = e.clientX - lastPointerRef.current.x;
      const dy = e.clientY - lastPointerRef.current.y;
      lastPointerRef.current = { x: e.clientX, y: e.clientY };
      transformRef.current.x += dx;
      transformRef.current.y += dy;
      wakeRef.current();
      return;
    }

    const hit = hitTestNode(world.x, world.y);
    const nextHoverId = hit?.data.id ?? null;
    if (hoveredIdRef.current !== nextHoverId) {
      hoveredIdRef.current = nextHoverId;
      setHoveredNode(hit?.data ?? null);
      wakeRef.current();
    }
  };

  const endPointer = (e: React.PointerEvent<HTMLCanvasElement>, cancelled: boolean) => {
    activePointersRef.current.delete(e.pointerId);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore release errors
    }

    if (activePointersRef.current.size >= 2) {
      pinchStateRef.current = getPinchMetrics();
      return;
    }

    if (activePointersRef.current.size === 1) {
      pinchStateRef.current = null;
      const remaining = activePointersRef.current.values().next().value;
      if (remaining) {
        lastPointerRef.current = { x: remaining.x, y: remaining.y };
        isPanningRef.current = !cancelled;
      }
      return;
    }

    const wasPinching = wasPinchingRef.current;
    wasPinchingRef.current = false;
    pinchStateRef.current = null;

    const draggedId = draggingNodeIdRef.current;
    draggingNodeIdRef.current = null;
    isPanningRef.current = false;

    if (cancelled || wasPinching) {
      wakeRef.current();
      return;
    }

    const movedDist = Math.hypot(
      e.clientX - pointerDownPosRef.current.x,
      e.clientY - pointerDownPosRef.current.y,
    );
    const dragged = draggedId
      ? simNodesRef.current.find((s) => s.data.id === draggedId) ?? null
      : null;

    if (dragged && movedDist < 6) {
      if (e.pointerType === 'touch') {
        const now = Date.now();
        if (
          lastTapRef.current &&
          lastTapRef.current.id === dragged.data.id &&
          now - lastTapRef.current.time < 420
        ) {
          activateNode(dragged.data);
          selectedMobileNodeIdRef.current = null;
          setSelectedMobileNode(null);
        } else {
          lastTapRef.current = { id: dragged.data.id, time: now };
          hoveredIdRef.current = dragged.data.id;
          selectedMobileNodeIdRef.current = dragged.data.id;
          setSelectedMobileNode(dragged.data);
          wakeRef.current();
        }
      } else {
        activateNode(dragged.data);
      }
    } else if (!dragged && movedDist < 6 && e.pointerType === 'touch') {
      hoveredIdRef.current = null;
      selectedMobileNodeIdRef.current = null;
      setSelectedMobileNode(null);
      wakeRef.current();
    }
  };

  const controlBtnClass = isDark
    ? 'border-white/10 bg-[#252528]/90 text-zinc-300 hover:bg-[#303035] hover:text-white'
    : 'border-zinc-300/80 bg-white/90 text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900';

  return (
    <div
      ref={containerRef}
      className={`relative h-full w-full overflow-hidden select-none ${className ?? ''}`}
    >
      <canvas
        ref={canvasRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => endPointer(e, false)}
        onPointerCancel={(e) => endPointer(e, true)}
        onPointerLeave={(e) => {
          if (e.pointerType === 'touch' || activePointersRef.current.size > 0) return;
          if (!selectedMobileNodeIdRef.current) {
            hoveredIdRef.current = null;
            setHoveredNode(null);
            wakeRef.current();
          }
        }}
        className={`block h-full w-full touch-none ${
          hoveredNode ? 'cursor-pointer' : 'cursor-grab active:cursor-grabbing'
        }`}
      />

      {/* Top-Right Obsidian Floating Controls (Gear + Settings Drawer) */}
      <div className="pointer-events-none absolute right-2.5 top-2.5 z-20 flex max-h-[calc(100%-3.5rem)] flex-col items-end gap-2">
        {!settingsOpen ? (
          <div className="pointer-events-auto flex items-center gap-1">
            {mode === 'local' && onExpandFull && (
              <button
                type="button"
                onClick={onExpandFull}
                title="Open global graph view (Ctrl+Shift+G)"
                aria-label="Open global graph view"
                className={`rounded-md border p-1.5 shadow-xs backdrop-blur-sm transition-colors ${controlBtnClass}`}
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </button>
            )}
            {onToggleSettings && (
              <button
                type="button"
                onClick={onToggleSettings}
                title="Open graph settings"
                aria-label="Open graph settings"
                aria-expanded={settingsOpen}
                className={`rounded-md border p-1.5 shadow-xs backdrop-blur-sm transition-colors ${controlBtnClass}`}
              >
                <Settings2 className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        ) : (
          <div className="pointer-events-auto flex max-h-full overflow-hidden">{settingsPanel}</div>
        )}
      </div>

      {/* Bottom-Right Minimal Zoom & Fit Pill */}
      <div
        className={`absolute bottom-2.5 right-2.5 z-10 flex items-center gap-0.5 rounded-md border p-0.5 shadow-xs backdrop-blur-sm ${
          isDark
            ? 'border-white/10 bg-[#252528]/90 text-zinc-300'
            : 'border-zinc-300/80 bg-white/90 text-zinc-600'
        }`}
      >
        <button
          type="button"
          onClick={() => zoomBy(0.84)}
          title="Zoom out"
          aria-label="Zoom out"
          className={`rounded p-1 transition-colors ${
            isDark ? 'hover:bg-white/10 hover:text-white' : 'hover:bg-zinc-100 hover:text-zinc-900'
          }`}
        >
          <Minus className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={() => zoomBy(1.19)}
          title="Zoom in"
          aria-label="Zoom in"
          className={`rounded p-1 transition-colors ${
            isDark ? 'hover:bg-white/10 hover:text-white' : 'hover:bg-zinc-100 hover:text-zinc-900'
          }`}
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={fitView}
          title="Fit graph to view"
          aria-label="Fit graph to view"
          className={`rounded p-1 transition-colors ${
            isDark ? 'hover:bg-white/10 hover:text-white' : 'hover:bg-zinc-100 hover:text-zinc-900'
          }`}
        >
          <Crosshair className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Empty state */}
      {visibleNodes.length === 0 && (
        <div
          className={`pointer-events-none absolute inset-0 flex items-center justify-center p-4 text-center text-xs ${
            isDark ? 'text-zinc-500' : 'text-zinc-400'
          }`}
        >
          No matching notes in graph.
        </div>
      )}

      {/* Subtle Obsidian Desktop Hover Status Pill (non-intrusive, bottom-left) */}
      {hoveredNode && !selectedMobileNode && (
        <div
          className={`pointer-events-none absolute bottom-2.5 left-2.5 z-10 flex max-w-[65%] items-center gap-2 rounded-md border px-2.5 py-1 text-[11px] shadow-sm backdrop-blur-md ${
            isDark
              ? 'border-white/10 bg-[#252528]/90 text-zinc-200'
              : 'border-zinc-200 bg-white/92 text-zinc-800'
          }`}
        >
          <span
            className="h-2 w-2 shrink-0 rounded-full"
            style={{
              backgroundColor: hoveredNode.is_tag
                ? '#4ade80'
                : hoveredNode.is_ghost
                  ? '#71717a'
                  : settings.colorByPara
                    ? PARA_COLORS[hoveredNode.para_category].fill
                    : '#a882ff',
            }}
          />
          <span className="truncate font-medium">{hoveredNode.title}</span>
          {hoveredNode.folder_path && (
            <span className="hidden truncate text-[10px] opacity-65 sm:inline">
              {hoveredNode.folder_path}
            </span>
          )}
          <span className="shrink-0 text-[10px] opacity-60">
            · {hoveredNode.is_ghost ? 'unresolved' : `${hoveredNode.link_count} links`}
          </span>
        </div>
      )}

      {/* Mobile Touch Preview Card (only shown when tapping a node on touch screens) */}
      {selectedMobileNode && (
        <div
          className={`absolute bottom-12 left-2.5 right-2.5 z-10 rounded-lg border p-2.5 shadow-xl backdrop-blur-md ${
            isDark
              ? 'border-white/12 bg-[#232327]/95 text-zinc-100'
              : 'border-zinc-200 bg-white/95 text-zinc-900'
          } ${mode === 'full' ? 'max-w-xs' : ''}`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{
                    backgroundColor: selectedMobileNode.is_tag
                      ? '#4ade80'
                      : selectedMobileNode.is_ghost
                        ? '#71717a'
                        : settings.colorByPara
                          ? PARA_COLORS[selectedMobileNode.para_category].fill
                          : '#a882ff',
                  }}
                />
                <span className="truncate text-xs font-semibold">{selectedMobileNode.title}</span>
              </div>
              <div className="mt-0.5 flex items-center gap-1.5 text-[10px] opacity-65">
                {selectedMobileNode.folder_path && (
                  <span className="inline-flex items-center gap-0.5 truncate">
                    <Folder className="h-2.5 w-2.5" />
                    {selectedMobileNode.folder_path}
                  </span>
                )}
                <span>{selectedMobileNode.link_count} links</span>
              </div>
            </div>
            <button
              type="button"
              onClick={() => activateNode(selectedMobileNode)}
              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[#7c3aed] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#6d28d9]"
            >
              {selectedMobileNode.is_tag ? (
                <>Filter</>
              ) : selectedMobileNode.is_ghost ? (
                <>
                  <FilePlus2 className="h-3 w-3" />
                  Create
                </>
              ) : (
                <>
                  <ExternalLink className="h-3 w-3" />
                  Open
                </>
              )}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
