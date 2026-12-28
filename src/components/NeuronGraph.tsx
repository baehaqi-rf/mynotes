import { useEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, FilePlus2, Folder, Maximize2, RotateCcw } from 'lucide-react';
import type { GraphEdge, GraphNode } from '@shared/types';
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
  const draggingNodeRef = useRef<SimNode | null>(null);
  const isPanningRef = useRef(false);
  const lastPointerRef = useRef({ x: 0, y: 0 });
  const pointerDownPosRef = useRef({ x: 0, y: 0 });
  const pinchDistRef = useRef<number | null>(null);
  const energyRef = useRef(1.0);
  const wakeRef = useRef<() => void>(() => {});
  const lastTapRef = useRef<{ id: string; time: number } | null>(null);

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
      // Include 1-hop neighbors of matched nodes for context
      for (const e of edges) {
        if (matchedIds.has(e.source)) matchedIds.add(e.target);
        if (matchedIds.has(e.target)) matchedIds.add(e.source);
      }
      baseNodes = baseNodes.filter((n) => matchedIds.has(n.id));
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

  // Initialize simulation nodes & edges while preserving existing positions for smoothness
  useEffect(() => {
    const prevById = new Map(simNodesRef.current.map((s) => [s.data.id, s]));
    const count = Math.max(visibleNodes.length, 1);
    const spread = mode === 'local' ? 88 : Math.min(240, 80 + Math.sqrt(count) * 32);

    const nextSimNodes: SimNode[] = visibleNodes.map((n, idx) => {
      const existing = prevById.get(n.id);
      const isCenter = n.id === activeNoteId;
      const radius = n.is_ghost
        ? 5.5
        : Math.min(15, 6 + Math.sqrt(Math.max(n.link_count, 0)) * 2.4 + (isCenter ? 2 : 0));

      if (existing) {
        return {
          ...existing,
          data: n,
          radius,
        };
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
    energyRef.current = 1.0;
    wakeRef.current();
  }, [visibleNodes, displayEdges, activeNoteId, mode]);

  const resetCamera = () => {
    transformRef.current = { x: 0, y: 0, scale: 1 };
    energyRef.current = Math.max(energyRef.current, 0.25);
    wakeRef.current();
  };

  // Main High-DPI Canvas 2D simulation + rendering loop with Auto-Sleep physics
  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let width = container.clientWidth || 280;
    let height = container.clientHeight || 240;
    let dpr = window.devicePixelRatio || 1;
    let rafId: number | null = null;
    let disposed = false;

    const resize = () => {
      width = container.clientWidth || 280;
      height = container.clientHeight || 240;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      wake();
    };

    const stepPhysics = () => {
      const sNodes = simNodesRef.current;
      const sEdges = simEdgesRef.current;
      const nCount = sNodes.length;
      if (nCount === 0) return 0;

      const repulsion = mode === 'local' ? 2400 : 3400;
      const springLen = mode === 'local' ? 78 : 112;
      const gravity = mode === 'local' ? 0.032 : 0.016;

      // Pairwise Coulomb repulsion
      for (let i = 0; i < nCount; i++) {
        const a = sNodes[i];
        for (let j = i + 1; j < nCount; j++) {
          const b = sNodes[j];
          let dx = b.x - a.x;
          let dy = b.y - a.y;
          let distSq = dx * dx + dy * dy;
          if (distSq < 1) {
            dx = (Math.random() - 0.5) * 2;
            dy = (Math.random() - 0.5) * 2;
            distSq = 1;
          }
          const dist = Math.sqrt(distSq);
          const force = Math.min(repulsion / distSq, 22);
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
        const stiffness = e.type === 'wikilink' ? 0.035 : 0.014;
        const displacement = dist - targetDist;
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
        if (draggingNodeRef.current === node) {
          node.vx = 0;
          node.vy = 0;
          continue;
        }
        const pull = mode === 'local' && node.data.id === activeNoteId ? gravity * 3.5 : gravity;
        node.vx -= node.x * pull;
        node.vy -= node.y * pull;

        // Velocity damping
        node.vx *= 0.82;
        node.vy *= 0.82;

        // Cap per-step displacement
        const speed = Math.sqrt(node.vx * node.vx + node.vy * node.vy);
        if (speed > 18) {
          node.vx = (node.vx / speed) * 18;
          node.vy = (node.vy / speed) * 18;
        }
        node.x += node.vx;
        node.y += node.vy;
        totalKinetic += speed;
      }

      return totalKinetic / nCount;
    };

    const draw = (timeMs: number) => {
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // Background cosmic/neural radial gradient
      const bgGrad = ctx.createRadialGradient(
        width * 0.5,
        height * 0.45,
        12,
        width * 0.5,
        height * 0.5,
        Math.max(width, height) * 0.75,
      );
      if (isDark) {
        bgGrad.addColorStop(0, '#11162a');
        bgGrad.addColorStop(0.65, '#0b0e19');
        bgGrad.addColorStop(1, '#070912');
      } else {
        bgGrad.addColorStop(0, '#f8faff');
        bgGrad.addColorStop(1, '#eef2ff');
      }
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, width, height);

      // Subtle neural grid dots in full mode
      if (mode === 'full') {
        ctx.fillStyle = isDark ? 'rgba(148, 163, 184, 0.07)' : 'rgba(99, 102, 241, 0.08)';
        const step = 36;
        for (let gx = (width % step) / 2; gx < width; gx += step) {
          for (let gy = (height % step) / 2; gy < height; gy += step) {
            ctx.fillRect(gx, gy, 1.2, 1.2);
          }
        }
      }

      const { x: panX, y: panY, scale } = transformRef.current;
      ctx.translate(width / 2 + panX, height / 2 + panY);
      ctx.scale(scale, scale);

      const focusId = hoveredIdRef.current;
      const focusNeighbors = focusId ? adjacency.get(focusId) ?? new Set<string>() : null;
      const pulseT = (timeMs * 0.00038) % 1;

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
        // Subtle perpendicular curve offset for organic neural look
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
            ctx.strokeStyle = isDark ? 'rgba(129, 140, 248, 0.08)' : 'rgba(79, 70, 229, 0.08)';
          } else {
            ctx.strokeStyle = isDark
              ? focusId
                ? 'rgba(129, 140, 248, 0.78)'
                : 'rgba(129, 140, 248, 0.42)'
              : focusId
                ? 'rgba(79, 70, 229, 0.75)'
                : 'rgba(79, 70, 229, 0.36)';
          }
          ctx.stroke();

          // Animated synaptic light pulse along highlighted/active wikilink axons
          if (isHighlighted && (focusId || mode === 'full' || edge.source.data.id === activeNoteId || edge.target.data.id === activeNoteId)) {
            const t = (pulseT + edge.phaseOffset) % 1;
            const inv = 1 - t;
            const px = inv * inv * sx + 2 * inv * t * cx + t * t * tx;
            const py = inv * inv * sy + 2 * inv * t * cy + t * t * ty;

            const pulseGrad = ctx.createRadialGradient(px, py, 0.5, px, py, 5.5);
            pulseGrad.addColorStop(0, isDark ? 'rgba(199, 210, 254, 0.95)' : 'rgba(79, 70, 229, 0.95)');
            pulseGrad.addColorStop(1, 'rgba(99, 102, 241, 0)');
            ctx.fillStyle = pulseGrad;
            ctx.beginPath();
            ctx.arc(px, py, 5.5, 0, Math.PI * 2);
            ctx.fill();
          }
        } else {
          // Subtle dashed implicit folder/tag cluster link
          ctx.setLineDash([3, 4]);
          ctx.lineWidth = 0.9;
          ctx.strokeStyle =
            focusId && !isHighlighted
              ? isDark
                ? 'rgba(148, 163, 184, 0.04)'
                : 'rgba(100, 116, 139, 0.04)'
              : isDark
                ? 'rgba(148, 163, 184, 0.16)'
                : 'rgba(100, 116, 139, 0.2)';
          ctx.stroke();
        }
        ctx.restore();
      }

      // 2. Draw glowing neuron nodes + labels
      for (const node of simNodesRef.current) {
        const isActive = node.data.id === activeNoteId;
        const isHovered = node.data.id === focusId;
        const isNeighbor = Boolean(focusNeighbors?.has(node.data.id));
        const dimmed = Boolean(focusId && !isHovered && !isNeighbor);
        const palette = PARA_COLORS[node.data.para_category];

        ctx.save();
        ctx.globalAlpha = dimmed ? 0.16 : 1;

        // Outer synaptic glow halo
        if (!node.data.is_ghost) {
          const haloRadius = node.radius * (isHovered || isActive ? 3.2 : 2.3);
          const halo = ctx.createRadialGradient(
            node.x,
            node.y,
            node.radius * 0.3,
            node.x,
            node.y,
            haloRadius,
          );
          halo.addColorStop(0, palette.glow);
          halo.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.fillStyle = halo;
          ctx.beginPath();
          ctx.arc(node.x, node.y, haloRadius, 0, Math.PI * 2);
          ctx.fill();
        }

        // Active note pulsing outer ring
        if (isActive) {
          const ringR = node.radius + 4 + Math.sin(timeMs * 0.004) * 1.4;
          ctx.beginPath();
          ctx.arc(node.x, node.y, ringR, 0, Math.PI * 2);
          ctx.strokeStyle = isDark ? 'rgba(255, 255, 255, 0.72)' : palette.fill;
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }

        // Neuron soma body
        ctx.beginPath();
        ctx.arc(node.x, node.y, node.radius, 0, Math.PI * 2);
        if (node.data.is_ghost) {
          ctx.setLineDash([2.5, 2.5]);
          ctx.fillStyle = isDark ? 'rgba(148, 163, 184, 0.12)' : 'rgba(100, 116, 139, 0.1)';
          ctx.fill();
          ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.65)' : 'rgba(100, 116, 139, 0.65)';
          ctx.lineWidth = 1.3;
          ctx.stroke();
        } else {
          ctx.fillStyle = palette.fill;
          ctx.fill();
          // Bright specular neuron nucleus core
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

        // Crisp node label (always visible in local mode, or when zoomed/important/hovered in full mode)
        const showLabel =
          mode === 'local' ||
          isHovered ||
          isActive ||
          isNeighbor ||
          node.data.link_count >= 2 ||
          simNodesRef.current.length <= 28 ||
          scale >= 1.15;

        if (showLabel) {
          const label =
            node.data.title.length > 26
              ? `${node.data.title.slice(0, 25).trimEnd()}…`
              : node.data.title;
          ctx.font = `${isHovered || isActive ? '600' : '500'} ${mode === 'local' ? 10.5 : 11}px system-ui, -apple-system, sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.fillStyle = isDark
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

    const tick = (timeMs: number) => {
      if (disposed) return;
      rafId = null;

      if (energyRef.current > 0.04 || draggingNodeRef.current) {
        const avgSpeed = stepPhysics();
        energyRef.current = draggingNodeRef.current ? 0.5 : Math.max(avgSpeed, energyRef.current * 0.94);
      }

      draw(timeMs);

      const hasWikilinks = simEdgesRef.current.some((e) => e.type === 'wikilink');
      const shouldKeepAnimating =
        energyRef.current > 0.04 ||
        Boolean(draggingNodeRef.current) ||
        Boolean(hoveredIdRef.current) ||
        (mode === 'full' && hasWikilinks);

      if (shouldKeepAnimating) {
        rafId = requestAnimationFrame(tick);
      }
    };

    const wake = () => {
      if (disposed || rafId !== null) return;
      rafId = requestAnimationFrame(tick);
    };
    wakeRef.current = wake;

    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(container);

    return () => {
      disposed = true;
      ro.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [adjacency, activeNoteId, isDark, mode]);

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

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const world = screenToWorld(e.clientX, e.clientY);
    const hit = hitTestNode(world.x, world.y);
    pointerDownPosRef.current = { x: e.clientX, y: e.clientY };
    lastPointerRef.current = { x: e.clientX, y: e.clientY };

    if (hit) {
      draggingNodeRef.current = hit;
      e.currentTarget.setPointerCapture(e.pointerId);
      wakeRef.current();
    } else {
      isPanningRef.current = true;
      e.currentTarget.setPointerCapture(e.pointerId);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const world = screenToWorld(e.clientX, e.clientY);

    if (draggingNodeRef.current) {
      draggingNodeRef.current.x = world.x;
      draggingNodeRef.current.y = world.y;
      energyRef.current = 0.5;
      wakeRef.current();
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

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const movedDist = Math.hypot(
      e.clientX - pointerDownPosRef.current.x,
      e.clientY - pointerDownPosRef.current.y,
    );
    const dragged = draggingNodeRef.current;
    draggingNodeRef.current = null;
    isPanningRef.current = false;

    if (dragged && movedDist < 6) {
      if (e.pointerType === 'touch') {
        const now = Date.now();
        if (lastTapRef.current && lastTapRef.current.id === dragged.data.id && now - lastTapRef.current.time < 420) {
          activateNode(dragged.data);
          setSelectedMobileNode(null);
        } else {
          lastTapRef.current = { id: dragged.data.id, time: now };
          hoveredIdRef.current = dragged.data.id;
          setSelectedMobileNode(dragged.data);
          wakeRef.current();
        }
      } else {
        activateNode(dragged.data);
      }
    } else if (!dragged && movedDist < 6 && e.pointerType === 'touch') {
      hoveredIdRef.current = null;
      setSelectedMobileNode(null);
      wakeRef.current();
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const zoomFactor = e.deltaY < 0 ? 1.12 : 0.89;
    const prevScale = transformRef.current.scale;
    const nextScale = Math.min(Math.max(prevScale * zoomFactor, 0.32), 3.6);
    transformRef.current.scale = nextScale;
    wakeRef.current();
  };

  // Two-finger pinch-to-zoom on Android/iOS touchscreens
  const handleTouchMove = (e: React.TouchEvent<HTMLCanvasElement>) => {
    if (e.touches.length === 2) {
      const dist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY,
      );
      if (pinchDistRef.current !== null && pinchDistRef.current > 0) {
        const factor = dist / pinchDistRef.current;
        transformRef.current.scale = Math.min(
          Math.max(transformRef.current.scale * factor, 0.32),
          3.6,
        );
        wakeRef.current();
      }
      pinchDistRef.current = dist;
    }
  };

  const handleTouchEnd = () => {
    pinchDistRef.current = null;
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
        onPointerUp={handlePointerUp}
        onPointerLeave={() => {
          draggingNodeRef.current = null;
          isPanningRef.current = false;
          if (!selectedMobileNode) {
            hoveredIdRef.current = null;
            setHoveredNode(null);
            wakeRef.current();
          }
        }}
        onWheel={handleWheel}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        className="block h-full w-full touch-none cursor-grab active:cursor-grabbing"
      />

      {/* Corner quick controls */}
      <div className="absolute right-2 top-2 flex items-center gap-1">
        <button
          type="button"
          onClick={resetCamera}
          title="Reset tampilan neuron"
          aria-label="Reset graph zoom"
          className="rounded-lg border border-white/10 bg-black/45 p-1.5 text-slate-200 backdrop-blur-sm transition hover:bg-black/65"
        >
          <RotateCcw className="h-3.5 w-3.5" />
        </button>
        {mode === 'local' && onExpandFull && (
          <button
            type="button"
            onClick={onExpandFull}
            title="Buka Full Neural Map (Ctrl+Shift+G)"
            aria-label="Open full neural map"
            className="rounded-lg border border-white/10 bg-black/45 p-1.5 text-slate-200 backdrop-blur-sm transition hover:bg-black/65"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {/* Empty graph hint */}
      {visibleNodes.length === 0 && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4 text-center text-xs text-slate-400">
          Belum ada neuron catatan untuk ditampilkan.
        </div>
      )}

      {/* Floating Hover / Tap Inspection Card */}
      {previewNode && (
        <div
          className={`absolute bottom-2.5 left-2.5 right-2.5 z-10 rounded-xl border border-white/15 bg-slate-950/88 p-3 text-slate-100 shadow-2xl backdrop-blur-md ${
            mode === 'full' ? 'max-w-sm' : ''
          }`}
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
                <span className="truncate text-xs font-semibold text-white">
                  {previewNode.title}
                </span>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-slate-400">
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
            <p className="mt-1.5 line-clamp-2 text-[11px] leading-relaxed text-slate-300">
              {previewNode.excerpt}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
