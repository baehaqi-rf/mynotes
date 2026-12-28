import { useEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, FilePlus2, Folder, Maximize2, RotateCcw } from 'lucide-react';
import type { GraphEdge, GraphNode, ParaCategory } from '@shared/types';
import { PARA_COLORS } from '@shared/wikilinks';

export interface NeuronGraphProps {
  nodes: GraphNode[];
  edges: GraphEdge[];
  activeNoteId?: string | null;
  mode: 'local' | 'full';
  showImplicitClusters?: boolean;
  showOrphans?: boolean;
  searchQuery?: string;
  onSelectNote: (noteId: string) => void;
  onCreateGhostNote: (title: string) => void;
  onExpandFull?: () => void;
}

interface SimNode {
  data: GraphNode;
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
  phaseOffset: number;
}

const HALO_SPRITE_SIZE = 64;
const PULSE_SPRITE_SIZE = 24;
const MIN_SCALE = 0.32;
const MAX_SCALE = 3.6;

function createHaloSprites(): Record<ParaCategory, HTMLCanvasElement> {
  const sprites = {} as Record<ParaCategory, HTMLCanvasElement>;
  const half = HALO_SPRITE_SIZE / 2;

  for (const key of Object.keys(PARA_COLORS) as ParaCategory[]) {
    const canvas = document.createElement('canvas');
    canvas.width = HALO_SPRITE_SIZE;
    canvas.height = HALO_SPRITE_SIZE;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const grad = ctx.createRadialGradient(half, half, half * 0.1, half, half, half);
      grad.addColorStop(0, PARA_COLORS[key].glow);
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, HALO_SPRITE_SIZE, HALO_SPRITE_SIZE);
    }
    sprites[key] = canvas;
  }

  return sprites;
}

function createPulseSprite(isDark: boolean): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = PULSE_SPRITE_SIZE;
  canvas.height = PULSE_SPRITE_SIZE;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const half = PULSE_SPRITE_SIZE / 2;
    const grad = ctx.createRadialGradient(half, half, 1, half, half, half);
    grad.addColorStop(0, isDark ? 'rgba(199, 210, 254, 0.95)' : 'rgba(79, 70, 229, 0.95)');
    grad.addColorStop(1, 'rgba(99, 102, 241, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, PULSE_SPRITE_SIZE, PULSE_SPRITE_SIZE);
  }
  return canvas;
}

/**
 * Generates subtle implicit folder & shared-tag synaptic edges so the Neural Map
 * immediately visualizes PARA clusters even before every note has explicit [[wikilinks]].
 */
function buildDisplayEdges(
  visibleNodes: GraphNode[],
  explicitEdges: GraphEdge[],
  includeImplicit: boolean,
): GraphEdge[] {
  const idSet = new Set(visibleNodes.map((n) => n.id));
  const out: GraphEdge[] = [];
  const pairSeen = new Set<string>();

  for (const e of explicitEdges) {
    if (!idSet.has(e.source) || !idSet.has(e.target) || e.source === e.target) continue;
    const key = e.source < e.target ? `${e.source}::${e.target}` : `${e.target}::${e.source}`;
    pairSeen.add(key);
    out.push(e);
  }

  if (!includeImplicit) return out;

  // Star-topology within each folder (connects each note to the highest-degree/most-recent hub in that folder)
  const byFolder = new Map<string, GraphNode[]>();
  for (const n of visibleNodes) {
    if (n.is_ghost || !n.folder_id) continue;
    const list = byFolder.get(n.folder_id);
    if (list) list.push(n);
    else byFolder.set(n.folder_id, [n]);
  }
  for (const members of byFolder.values()) {
    if (members.length < 2) continue;
    members.sort((a, b) => b.link_count - a.link_count || b.updated_at - a.updated_at);
    const hub = members[0];
    for (let i = 1; i < Math.min(members.length, 24); i++) {
      const m = members[i];
      const key = hub.id < m.id ? `${hub.id}::${m.id}` : `${m.id}::${hub.id}`;
      if (pairSeen.has(key)) continue;
      pairSeen.add(key);
      out.push({ source: hub.id, target: m.id, type: 'folder' });
    }
  }

  // Star-topology for shared tags (skip generic 'daily-note' tag if already grouped by Daily Notes folder)
  const byTag = new Map<string, GraphNode[]>();
  for (const n of visibleNodes) {
    if (n.is_ghost) continue;
    for (const rawTag of n.tags) {
      const tag = rawTag.toLowerCase();
      if (tag === 'daily-note') continue;
      const list = byTag.get(tag);
      if (list) list.push(n);
      else byTag.set(tag, [n]);
    }
  }
  for (const [tag, members] of byTag.entries()) {
    if (members.length < 2) continue;
    const hub = members[0];
    for (let i = 1; i < Math.min(members.length, 16); i++) {
      const m = members[i];
      const key = hub.id < m.id ? `${hub.id}::${m.id}` : `${m.id}::${hub.id}`;
      if (pairSeen.has(key)) continue;
      pairSeen.add(key);
      out.push({ source: hub.id, target: m.id, type: 'tag', label: `#${tag}` });
    }
  }

  return out;
}

export function NeuronGraph({
  nodes,
  edges,
  activeNoteId,
  mode,
  showImplicitClusters = true,
  showOrphans = true,
  searchQuery = '',
  onSelectNote,
  onCreateGhostNote,
  onExpandFull,
}: NeuronGraphProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [hoveredNode, setHoveredNode] = useState<GraphNode | null>(null);
  const [selectedMobileNode, setSelectedMobileNode] = useState<GraphNode | null>(null);
  const [isDark, setIsDark] = useState(true);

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

  // Refs synced cleanly without tearing down the canvas effect
  const adjacencyRef = useRef<Map<string, Set<string>>>(new Map());
  const activeNoteIdRef = useRef<string | null | undefined>(activeNoteId);
  const isDarkRef = useRef(isDark);

  // Track theme changes cleanly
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

  // Filter nodes & compute edges
  const { visibleNodes, displayEdges, adjacency } = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    let baseNodes = nodes;

    if (!showOrphans && mode === 'full') {
      baseNodes = baseNodes.filter(
        (n) => n.link_count > 0 || n.id === activeNoteId || n.is_ghost,
      );
    }

    if (q) {
      const matchedIds = new Set(
        baseNodes
          .filter(
            (n) =>
              n.title.toLowerCase().includes(q) ||
              n.folder_path.toLowerCase().includes(q) ||
              n.tags.some((t) => t.toLowerCase().includes(q)),
          )
          .map((n) => n.id),
      );
      // Include strictly 1-hop neighbors without mutating matchedIds during iteration
      const expandedIds = new Set(matchedIds);
      for (const e of edges) {
        if (matchedIds.has(e.source)) expandedIds.add(e.target);
        if (matchedIds.has(e.target)) expandedIds.add(e.source);
      }
      baseNodes = baseNodes.filter((n) => expandedIds.has(n.id));
    }

    const allEdges = buildDisplayEdges(baseNodes, edges, showImplicitClusters);

    if (mode === 'local' && activeNoteId) {
      const adj = new Map<string, Set<string>>();
      for (const e of allEdges) {
        if (!adj.has(e.source)) adj.set(e.source, new Set());
        if (!adj.has(e.target)) adj.set(e.target, new Set());
        adj.get(e.source)!.add(e.target);
        adj.get(e.target)!.add(e.source);
      }
      const keep = new Set<string>([activeNoteId]);
      for (const nb of adj.get(activeNoteId) ?? []) {
        keep.add(nb);
      }
      const localNodes = baseNodes.filter((n) => keep.has(n.id));
      const localEdges = allEdges.filter((e) => keep.has(e.source) && keep.has(e.target));
      return { visibleNodes: localNodes, displayEdges: localEdges, adjacency: adj };
    }

    const adj = new Map<string, Set<string>>();
    for (const e of allEdges) {
      if (!adj.has(e.source)) adj.set(e.source, new Set());
      if (!adj.has(e.target)) adj.set(e.target, new Set());
      adj.get(e.source)!.add(e.target);
      adj.get(e.target)!.add(e.source);
    }

    return { visibleNodes: baseNodes, displayEdges: allEdges, adjacency: adj };
  }, [nodes, edges, activeNoteId, mode, showImplicitClusters, showOrphans, searchQuery]);

  // Lightweight sync for refs used by the persistent canvas effect
  useEffect(() => {
    adjacencyRef.current = adjacency;
    activeNoteIdRef.current = activeNoteId;
    isDarkRef.current = isDark;
    wakeRef.current();
  }, [adjacency, activeNoteId, isDark]);

  // Initialize simulation nodes & edges in place so active drags never lose identity
  useEffect(() => {
    const prevById = new Map(simNodesRef.current.map((s) => [s.data.id, s]));
    const visibleById = new Map(visibleNodes.map((n) => [n.id, n]));
    const count = Math.max(visibleNodes.length, 1);
    const spread = mode === 'local' ? 88 : Math.min(240, 80 + Math.sqrt(count) * 32);

    const nextSimNodes: SimNode[] = visibleNodes.map((n, idx) => {
      const existing = prevById.get(n.id);
      const isCenter = n.id === activeNoteId;
      const radius = n.is_ghost
        ? 5.5
        : Math.min(15, 6 + Math.sqrt(Math.max(n.link_count, 0)) * 2.4 + (isCenter ? 2 : 0));

      if (existing) {
        existing.data = n;
        existing.radius = radius;
        return existing;
      }

      const angle = (idx / count) * Math.PI * 2;
      const dist = isCenter ? 0 : spread * (0.45 + ((idx * 37) % 100) / 160);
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
    displayEdges.forEach((e, idx) => {
      const s = simMap.get(e.source);
      const t = simMap.get(e.target);
      if (s && t) {
        nextSimEdges.push({
          source: s,
          target: t,
          type: e.type,
          label: e.label,
          phaseOffset: (idx * 0.23) % 1,
        });
      }
    });

    simNodesRef.current = nextSimNodes;
    simEdgesRef.current = nextSimEdges;

    // Clear stale drag/hover/selection references if removed from visibleNodes
    if (draggingNodeIdRef.current && !visibleById.has(draggingNodeIdRef.current)) {
      draggingNodeIdRef.current = null;
    }
    if (hoveredIdRef.current && !visibleById.has(hoveredIdRef.current)) {
      hoveredIdRef.current = null;
      setHoveredNode(null);
    } else if (hoveredIdRef.current) {
      const updated = visibleById.get(hoveredIdRef.current) ?? null;
      if (updated) {
        setHoveredNode((prev) => (prev && prev.id === updated.id && prev !== updated ? updated : prev));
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

  const resetCamera = () => {
    transformRef.current = { x: 0, y: 0, scale: 1 };
    energyRef.current = Math.max(energyRef.current, 0.25);
    coolingRef.current = 1.0;
    wakeRef.current();
  };

  // Main High-DPI Canvas 2D simulation + rendering loop (depends ONLY on [mode] to avoid flicker/teardown)
  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    // Pre-rendered sprite caches (zero createRadialGradient calls during frame draws)
    const haloSprites = createHaloSprites();
    const pulseSpriteDark = createPulseSprite(true);
    const pulseSpriteLight = createPulseSprite(false);

    // Offscreen background cache (rebuilt only on resize or theme change)
    const bgCanvas = document.createElement('canvas');
    const bgCtx = bgCanvas.getContext('2d');
    let cachedBgDark: boolean | null = null;

    let width = container.clientWidth || 280;
    let height = container.clientHeight || 240;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    let rafId: number | null = null;
    let pulseTimerId: number | null = null;
    let disposed = false;

    const reducedMotionMq = window.matchMedia('(prefers-reduced-motion: reduce)');
    reducedMotionRef.current = reducedMotionMq.matches;

    const rebuildBgCache = (dark: boolean) => {
      if (!bgCtx) return;
      bgCanvas.width = Math.max(1, Math.floor(width * dpr));
      bgCanvas.height = Math.max(1, Math.floor(height * dpr));
      bgCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const bgGrad = bgCtx.createRadialGradient(
        width * 0.5,
        height * 0.45,
        12,
        width * 0.5,
        height * 0.5,
        Math.max(width, height) * 0.75,
      );
      if (dark) {
        bgGrad.addColorStop(0, '#11162a');
        bgGrad.addColorStop(0.65, '#0b0e19');
        bgGrad.addColorStop(1, '#070912');
      } else {
        bgGrad.addColorStop(0, '#f8faff');
        bgGrad.addColorStop(1, '#eef2ff');
      }
      bgCtx.fillStyle = bgGrad;
      bgCtx.fillRect(0, 0, width, height);

      if (mode === 'full') {
        bgCtx.fillStyle = dark ? 'rgba(148, 163, 184, 0.07)' : 'rgba(99, 102, 241, 0.08)';
        const step = 36;
        for (let gx = (width % step) / 2; gx < width; gx += step) {
          for (let gy = (height % step) / 2; gy < height; gy += step) {
            bgCtx.fillRect(gx, gy, 1.2, 1.2);
          }
        }
      }

      cachedBgDark = dark;
    };

    const resize = () => {
      width = container.clientWidth || 280;
      height = container.clientHeight || 240;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      rebuildBgCache(isDarkRef.current);
      wake();
    };

    const stepPhysics = () => {
      const sNodes = simNodesRef.current;
      const sEdges = simEdgesRef.current;
      const nCount = sNodes.length;
      if (nCount === 0) return 0;

      const activeId = activeNoteIdRef.current;
      const dragId = draggingNodeIdRef.current;
      const repulsion = mode === 'local' ? 2400 : 3400;
      const springLen = mode === 'local' ? 78 : 112;
      const gravity = mode === 'local' ? 0.032 : 0.016;
      const cutoff = mode === 'local' ? 320 : 480;
      const cutoffSq = cutoff * cutoff;
      const cooling = dragId !== null ? 1.0 : coolingRef.current;

      // Pairwise Coulomb repulsion with spatial distance cutoff
      for (let i = 0; i < nCount; i++) {
        const a = sNodes[i];
        for (let j = i + 1; j < nCount; j++) {
          const b = sNodes[j];
          let dx = b.x - a.x;
          let dy = b.y - a.y;
          let distSq = dx * dx + dy * dy;
          if (distSq > cutoffSq) continue;
          if (distSq < 1) {
            dx = (Math.random() - 0.5) * 2;
            dy = (Math.random() - 0.5) * 2;
            distSq = 1;
          }
          const rawForce = repulsion / distSq;
          if (rawForce < 0.01) continue;
          const force = Math.min(rawForce, 22) * cooling;
          const dist = Math.sqrt(distSq);
          const fx = (dx / dist) * force;
          const fy = (dy / dist) * force;
          a.vx -= fx;
          a.vy -= fy;
          b.vx += fx;
          b.vy += fy;
        }
      }

      // Hooke spring attraction along edges
      for (const e of sEdges) {
        const dx = e.target.x - e.source.x;
        const dy = e.target.y - e.source.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const targetDist = e.type === 'wikilink' ? springLen : springLen * 1.25;
        const stiffness = (e.type === 'wikilink' ? 0.035 : 0.014) * cooling;
        const displacement = dist - targetDist;
        if (Math.abs(displacement) < 0.25) continue;
        const fx = (dx / dist) * displacement * stiffness;
        const fy = (dy / dist) * displacement * stiffness;
        e.source.vx += fx;
        e.source.vy += fy;
        e.target.vx -= fx;
        e.target.vy -= fy;
      }

      // Gentle pull toward center (keeps active node anchored gently near center in local mode)
      let totalKinetic = 0;
      for (const node of sNodes) {
        if (dragId === node.data.id) {
          node.vx = 0;
          node.vy = 0;
          continue;
        }
        const pull = (mode === 'local' && node.data.id === activeId ? gravity * 3.5 : gravity) * cooling;
        node.vx -= node.x * pull;
        node.vy -= node.y * pull;

        // Velocity damping
        node.vx *= 0.82;
        node.vy *= 0.82;

        // Cap per-step displacement
        const speed = Math.sqrt(node.vx * node.vx + node.vy * node.vy);
        if (speed < 0.005) {
          node.vx = 0;
          node.vy = 0;
          continue;
        }
        if (speed > 18) {
          node.vx = (node.vx / speed) * 18;
          node.vy = (node.vy / speed) * 18;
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

    const draw = (timeMs: number, animatePulse: boolean) => {
      const dark = isDarkRef.current;
      const activeId = activeNoteIdRef.current;
      const adjacency = adjacencyRef.current;

      if (cachedBgDark !== dark) {
        rebuildBgCache(dark);
      }

      ctx.save();
      // Blit cached cosmic gradient + dot grid
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(bgCanvas, 0, 0);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const { x: panX, y: panY, scale } = transformRef.current;
      ctx.translate(width / 2 + panX, height / 2 + panY);
      ctx.scale(scale, scale);

      const focusId = hoveredIdRef.current;
      const focusNeighbors = focusId ? adjacency.get(focusId) ?? new Set<string>() : null;
      const pulseT = (timeMs * 0.00038) % 1;
      const pulseSprite = dark ? pulseSpriteDark : pulseSpriteLight;
      const pulseRadius = 5.5;

      // 1. Draw synaptic axon curves
      for (const edge of simEdgesRef.current) {
        const isWiki = edge.type === 'wikilink';
        const isHighlighted =
          !focusId ||
          edge.source.data.id === focusId ||
          edge.target.data.id === focusId;

        const sx = edge.source.x;
        const sy = edge.source.y;
        const tx = edge.target.x;
        const ty = edge.target.y;
        const mx = (sx + tx) / 2;
        const my = (sy + ty) / 2;
        const dx = tx - sx;
        const dy = ty - sy;
        const curveFactor = isWiki ? 0.12 : 0.06;
        const cx = mx - dy * curveFactor;
        const cy = my + dx * curveFactor;

        ctx.save();
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.quadraticCurveTo(cx, cy, tx, ty);

        if (isWiki) {
          ctx.lineWidth = focusId && isHighlighted ? 2.1 : 1.35;
          if (focusId && !isHighlighted) {
            ctx.strokeStyle = dark ? 'rgba(129, 140, 248, 0.08)' : 'rgba(79, 70, 229, 0.08)';
          } else {
            ctx.strokeStyle = dark
              ? focusId
                ? 'rgba(129, 140, 248, 0.78)'
                : 'rgba(129, 140, 248, 0.42)'
              : focusId
                ? 'rgba(79, 70, 229, 0.75)'
                : 'rgba(79, 70, 229, 0.36)';
          }
          ctx.stroke();

          // Animated synaptic light pulse using cached sprite (only when actively animating)
          if (animatePulse && isHighlighted && focusId) {
            const t = (pulseT + edge.phaseOffset) % 1;
            const inv = 1 - t;
            const px = inv * inv * sx + 2 * inv * t * cx + t * t * tx;
            const py = inv * inv * sy + 2 * inv * t * cy + t * t * ty;
            ctx.drawImage(
              pulseSprite,
              px - pulseRadius,
              py - pulseRadius,
              pulseRadius * 2,
              pulseRadius * 2,
            );
          }
        } else {
          // Subtle dashed implicit folder/tag cluster link
          ctx.setLineDash([3, 4]);
          ctx.lineWidth = 0.9;
          ctx.strokeStyle =
            focusId && !isHighlighted
              ? dark
                ? 'rgba(148, 163, 184, 0.04)'
                : 'rgba(100, 116, 139, 0.04)'
              : dark
                ? 'rgba(148, 163, 184, 0.16)'
                : 'rgba(100, 116, 139, 0.2)';
          ctx.stroke();
        }
        ctx.restore();
      }

      // 2. Draw glowing neuron nodes + labels
      const nodeCount = simNodesRef.current.length;
      for (const node of simNodesRef.current) {
        const isActive = node.data.id === activeId;
        const isHovered = node.data.id === focusId;
        const isNeighbor = Boolean(focusNeighbors?.has(node.data.id));
        const dimmed = Boolean(focusId && !isHovered && !isNeighbor);
        const palette = PARA_COLORS[node.data.para_category];

        ctx.save();
        ctx.globalAlpha = dimmed ? 0.16 : 1;

        // Pre-rendered outer synaptic glow halo sprite
        if (!node.data.is_ghost) {
          const haloRadius = node.radius * (isHovered || isActive ? 3.2 : 2.3);
          const sprite = haloSprites[node.data.para_category] ?? haloSprites.other;
          ctx.drawImage(
            sprite,
            node.x - haloRadius,
            node.y - haloRadius,
            haloRadius * 2,
            haloRadius * 2,
          );
        }

        // Active note outer ring (static when settled/reduced-motion, pulsing only during active animation)
        if (isActive) {
          const pulseDelta = animatePulse ? Math.sin(timeMs * 0.004) * 1.4 : 0;
          const ringR = node.radius + 4 + pulseDelta;
          ctx.beginPath();
          ctx.arc(node.x, node.y, ringR, 0, Math.PI * 2);
          ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.72)' : palette.fill;
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }

        // Neuron soma body
        ctx.beginPath();
        ctx.arc(node.x, node.y, node.radius, 0, Math.PI * 2);
        if (node.data.is_ghost) {
          ctx.setLineDash([2.5, 2.5]);
          ctx.fillStyle = dark ? 'rgba(148, 163, 184, 0.12)' : 'rgba(100, 116, 139, 0.1)';
          ctx.fill();
          ctx.strokeStyle = dark ? 'rgba(148, 163, 184, 0.65)' : 'rgba(100, 116, 139, 0.65)';
          ctx.lineWidth = 1.3;
          ctx.stroke();
        } else {
          ctx.fillStyle = palette.fill;
          ctx.fill();
          ctx.beginPath();
          ctx.arc(
            node.x - node.radius * 0.26,
            node.y - node.radius * 0.26,
            Math.max(1.5, node.radius * 0.34),
            0,
            Math.PI * 2,
          );
          ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';
          ctx.fill();
        }

        // Crisp node label
        const showLabel =
          mode === 'local' ||
          isHovered ||
          isActive ||
          isNeighbor ||
          node.data.link_count >= 2 ||
          nodeCount <= 28 ||
          scale >= 1.15;

        if (showLabel) {
          const label =
            node.data.title.length > 26
              ? `${node.data.title.slice(0, 25).trimEnd()}…`
              : node.data.title;
          ctx.font = `${isHovered || isActive ? '600' : '500'} ${mode === 'local' ? 10.5 : 11}px system-ui, -apple-system, sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.fillStyle = dark
            ? isHovered || isActive
              ? '#f8fafc'
              : 'rgba(226, 232, 240, 0.82)'
            : isHovered || isActive
              ? '#0f172a'
              : 'rgba(30, 41, 59, 0.85)';
          ctx.fillText(label, node.x, node.y + node.radius + 5);
        }

        ctx.restore();
      }

      ctx.restore();
    };

    const clearPulseTimer = () => {
      if (pulseTimerId !== null) {
        window.clearTimeout(pulseTimerId);
        pulseTimerId = null;
      }
    };

    const tick = (timeMs: number) => {
      if (disposed) return;
      rafId = null;

      const isDragging = draggingNodeIdRef.current !== null;
      const physicsActive = (energyRef.current > 0.04 && coolingRef.current > 0.04) || isDragging;
      if (physicsActive) {
        const avgSpeed = stepPhysics();
        energyRef.current = isDragging ? 0.5 : Math.max(avgSpeed, energyRef.current * 0.92);
        if (avgSpeed < 0.04 && !isDragging) {
          energyRef.current = Math.min(energyRef.current, avgSpeed);
        }
      }

      const focusId = hoveredIdRef.current;
      const canAnimateHoverPulse =
        mode === 'full' &&
        !reducedMotionRef.current &&
        focusId !== null &&
        simEdgesRef.current.some(
          (e) =>
            e.type === 'wikilink' &&
            (e.source.data.id === focusId || e.target.data.id === focusId),
        );

      const stillPhysics =
        (energyRef.current > 0.04 && coolingRef.current > 0.04) || draggingNodeIdRef.current !== null;

      draw(timeMs, canAnimateHoverPulse || (stillPhysics && !reducedMotionRef.current));

      if (stillPhysics) {
        clearPulseTimer();
        rafId = requestAnimationFrame(tick);
      } else if (canAnimateHoverPulse) {
        // Optional ~20fps throttled hover pulse strictly in Full mode when reduced-motion is off
        clearPulseTimer();
        pulseTimerId = window.setTimeout(() => {
          pulseTimerId = null;
          if (!disposed && rafId === null) {
            rafId = requestAnimationFrame(tick);
          }
        }, 50);
      } else {
        // Cleanly sleep at 0% CPU
        clearPulseTimer();
      }
    };

    const wake = () => {
      if (disposed) return;
      clearPulseTimer();
      if (rafId !== null) return;
      rafId = requestAnimationFrame(tick);
    };
    wakeRef.current = wake;

    // Native non-passive wheel listener to zoom around cursor without console warnings or panel scroll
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
      clearPulseTimer();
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
    const hitPad = 6 / transformRef.current.scale;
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

  const activateNode = (node: GraphNode) => {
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
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer capture is unsupported or already released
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

  const previewNode = selectedMobileNode ?? hoveredNode;

  return (
    <div
      ref={containerRef}
      className={`relative overflow-hidden select-none ${
        mode === 'local'
          ? 'h-56 w-full rounded-xl border border-[var(--border-subtle)]'
          : 'h-full w-full'
      }`}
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
        className="block h-full w-full touch-none cursor-grab active:cursor-grabbing"
      />

      {/* Corner quick controls */}
      <div className="absolute right-2 top-2 flex items-center gap-1">
        <button
          type="button"
          onClick={resetCamera}
          title="Reset tampilan neuron"
          aria-label="Reset graph zoom"
          className={`rounded-lg border p-1.5 backdrop-blur-sm transition ${
            isDark
              ? 'border-white/10 bg-black/45 text-slate-200 hover:bg-black/65'
              : 'border-slate-300/70 bg-white/80 text-slate-700 hover:bg-white'
          }`}
        >
          <RotateCcw className="h-3.5 w-3.5" />
        </button>
        {mode === 'local' && onExpandFull && (
          <button
            type="button"
            onClick={onExpandFull}
            title="Buka Full Neural Map (Ctrl+Shift+G)"
            aria-label="Open full neural map"
            className={`rounded-lg border p-1.5 backdrop-blur-sm transition ${
              isDark
                ? 'border-white/10 bg-black/45 text-slate-200 hover:bg-black/65'
                : 'border-slate-300/70 bg-white/80 text-slate-700 hover:bg-white'
            }`}
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {/* Empty graph hint */}
      {visibleNodes.length === 0 && (
        <div
          className={`pointer-events-none absolute inset-0 flex items-center justify-center p-4 text-center text-xs ${
            isDark ? 'text-slate-400' : 'text-slate-500'
          }`}
        >
          Belum ada neuron catatan untuk ditampilkan.
        </div>
      )}

      {/* Floating Hover / Tap Inspection Card */}
      {previewNode && (
        <div
          className={`absolute bottom-2.5 left-2.5 right-2.5 z-10 rounded-xl border p-3 shadow-2xl backdrop-blur-md ${
            isDark
              ? 'border-white/15 bg-slate-950/88 text-slate-100'
              : 'border-slate-200/90 bg-white/92 text-slate-900'
          } ${mode === 'full' ? 'max-w-sm' : ''}`}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span
                  className="h-2.5 w-2.5 shrink-0 rounded-full"
                  style={{
                    backgroundColor: previewNode.is_ghost
                      ? 'transparent'
                      : PARA_COLORS[previewNode.para_category].fill,
                    border: previewNode.is_ghost ? '1.5px dashed #94a3b8' : 'none',
                    boxShadow: previewNode.is_ghost
                      ? 'none'
                      : `0 0 8px ${PARA_COLORS[previewNode.para_category].glow}`,
                  }}
                />
                <span className="truncate text-xs font-semibold">
                  {previewNode.title}
                </span>
              </div>
              <div
                className={`mt-1 flex flex-wrap items-center gap-1.5 text-[10px] ${
                  isDark ? 'text-slate-400' : 'text-slate-500'
                }`}
              >
                <span
                  className="rounded-full px-1.5 py-0.5 font-medium"
                  style={{
                    backgroundColor: PARA_COLORS[previewNode.para_category].badgeBg,
                    color: PARA_COLORS[previewNode.para_category].badgeText,
                  }}
                >
                  {previewNode.is_ghost
                    ? 'Ghost Link'
                    : PARA_COLORS[previewNode.para_category].label}
                </span>
                {previewNode.folder_path && (
                  <span className="inline-flex items-center gap-0.5 truncate">
                    <Folder className="h-2.5 w-2.5" />
                    {previewNode.folder_path}
                  </span>
                )}
                <span>• {previewNode.link_count} koneksi</span>
              </div>
            </div>
            {selectedMobileNode && (
              <button
                type="button"
                onClick={() => activateNode(previewNode)}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-indigo-500 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-600"
              >
                {previewNode.is_ghost ? (
                  <>
                    <FilePlus2 className="h-3 w-3" />
                    Buat
                  </>
                ) : (
                  <>
                    <ExternalLink className="h-3 w-3" />
                    Buka
                  </>
                )}
              </button>
            )}
          </div>
          {previewNode.excerpt && (
            <p
              className={`mt-1.5 line-clamp-2 text-[11px] leading-relaxed ${
                isDark ? 'text-slate-300' : 'text-slate-600'
              }`}
            >
              {previewNode.excerpt}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
