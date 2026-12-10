"use client";

import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  useReactFlow,
  type Edge,
  type Node,
  type NodeMouseHandler,
  type NodeProps,
  type NodeTypes,
  type Viewport,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { X } from "lucide-react";

import {
  buildImpactGraphView,
  DEFAULT_MAX_NODES,
  NODE_WIDTH,
  type ImpactGraphView,
  type ViewEdge,
  type ViewNode,
  type ViewNodeKind,
  type ViewTier,
} from "@/lib/analysis/impact/graph-view";
import type { GraphNodePrediction } from "@/lib/analysis/impact/graph-predictions";
import type {
  ImpactGraphData,
  ImpactGraphNode,
} from "@/lib/analysis/impact/impact-graph";
import { cn } from "@/lib/utils";

type ImpactNodeData = {
  label: string;
  displayLabel: string;
  kind: ViewNodeKind;
  isRoute: boolean;
  path: string;
  memberCount?: number;
  prediction?: GraphNodePrediction;
};

type ImpactFlowNode = Node<ImpactNodeData, "impact">;

const EMPTY_SET: ReadonlySet<string> = new Set();

const FIT_VIEW_PADDING = 0.15;
const FIT_VIEW_OPTIONS = { padding: FIT_VIEW_PADDING };
const ESTIMATED_NODE_HEIGHT = 40;
const MIN_READABLE_FIT_ZOOM = 0.5;
const DEFAULT_FOCUS_ZOOM = 0.7;
const FALLBACK_CONTAINER_WIDTH = 960;
const VIEWPORT_EDGE_PADDING = 40;
const MIN_GRAPH_HEIGHT_PX = 320;
const MAX_GRAPH_HEIGHT_PX = 720;
const GRAPH_VERTICAL_PADDING_PX = 120;

interface GraphBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

type ViewportDecision =
  | { mode: "fit"; viewport: Viewport }
  | { mode: "focus"; viewport: Viewport };

function computeNodesBounds(nodes: readonly ViewNode[]): GraphBounds {
  if (nodes.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  }

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const node of nodes) {
    if (node.x < minX) minX = node.x;
    if (node.y < minY) minY = node.y;
    if (node.x + NODE_WIDTH > maxX) maxX = node.x + NODE_WIDTH;
    if (node.y + ESTIMATED_NODE_HEIGHT > maxY) {
      maxY = node.y + ESTIMATED_NODE_HEIGHT;
    }
  }

  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}

function computeViewportDecision(
  allBounds: GraphBounds,
  focusBounds: GraphBounds,
  containerWidth: number,
  containerHeight: number,
): ViewportDecision {
  const paddedWidth = Math.max(
    1,
    allBounds.width * (1 + FIT_VIEW_PADDING * 2),
  );
  const paddedHeight = Math.max(
    1,
    allBounds.height * (1 + FIT_VIEW_PADDING * 2),
  );
  const wholeFitZoom = Math.min(
    containerWidth / paddedWidth,
    containerHeight / paddedHeight,
  );

  if (wholeFitZoom >= MIN_READABLE_FIT_ZOOM) {
    const zoom = Math.min(1, wholeFitZoom);
    const x =
      (containerWidth - allBounds.width * zoom) / 2 - allBounds.minX * zoom;
    const y =
      (containerHeight - allBounds.height * zoom) / 2 - allBounds.minY * zoom;
    return {
      mode: "fit",
      viewport: { x, y, zoom },
    };
  }

  const zoom = DEFAULT_FOCUS_ZOOM;
  const x = VIEWPORT_EDGE_PADDING - focusBounds.minX * zoom;
  const focusedHeightPx = focusBounds.height * zoom;
  const y =
    focusedHeightPx <= containerHeight - VIEWPORT_EDGE_PADDING * 2
      ? (containerHeight - focusedHeightPx) / 2 - focusBounds.minY * zoom
      : VIEWPORT_EDGE_PADDING - focusBounds.minY * zoom;

  return {
    mode: "focus",
    viewport: { x, y, zoom },
  };
}

const AMBIGUOUS_LABELS: ReadonlySet<string> = new Set([
  "route.ts",
  "route.tsx",
  "page.tsx",
  "layout.tsx",
  "index.ts",
  "index.tsx",
]);

function getParentDirectoryName(filePath: string): string | null {
  const lastSlash = filePath.lastIndexOf("/");
  if (lastSlash <= 0) return null;
  const dir = filePath.slice(0, lastSlash);
  const parentSlash = dir.lastIndexOf("/");
  const parent = parentSlash >= 0 ? dir.slice(parentSlash + 1) : dir;
  return parent || null;
}

function getNodeDisplayLabel(
  node: Pick<ViewNode, "label" | "path" | "kind">,
  isDuplicateLabel: boolean,
): string {
  if (node.kind === "group") {
    return node.label;
  }
  if (!isDuplicateLabel && !AMBIGUOUS_LABELS.has(node.label)) {
    return node.label;
  }
  const parentDir = getParentDirectoryName(node.path);
  return parentDir ? `${parentDir}/${node.label}` : node.label;
}

const NODE_KIND_STYLES: Record<
  ViewNodeKind,
  {
    label: string;
    node: string;
    swatch: string;
  }
> = {
  changed: {
    label: "Changed",
    node: "border-risk-blocked bg-risk-blocked/25 text-foreground",
    swatch: "border-risk-blocked bg-risk-blocked",
  },
  direct: {
    label: "Direct",
    node: "border-risk-review bg-risk-review/25 text-foreground",
    swatch: "border-risk-review bg-risk-review",
  },
  indirect: {
    label: "Indirect",
    node: "border-muted-foreground/75 bg-muted-foreground/20 text-foreground",
    swatch: "border-muted-foreground bg-muted-foreground",
  },
  group: {
    label: "Group",
    node: "border-dashed border-muted-foreground/85 bg-muted-foreground/20 text-foreground",
    swatch: "border-dashed border-foreground/80 bg-muted-foreground",
  },
};

const LEGEND_KINDS: readonly ViewNodeKind[] = [
  "changed",
  "direct",
  "indirect",
  "group",
];

function tierLabel(tier: ViewTier): string {
  switch (tier) {
    case 0:
      return "Tier 0 (Changed)";
    case 1:
      return "Tier 1 (Direct)";
    case 2:
      return "Tier 2 (Indirect)";
    case 3:
      return "Tier 3 (Indirect)";
  }
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(false);

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }

    const mediaQueryList = window.matchMedia(query);
    const update = () => {
      setMatches(mediaQueryList.matches);
    };

    const frameId = window.requestAnimationFrame(update);
    mediaQueryList.addEventListener("change", update);

    return () => {
      window.cancelAnimationFrame(frameId);
      mediaQueryList.removeEventListener("change", update);
    };
  }, [query]);

  return matches;
}

function ImpactNode({ data, selected }: NodeProps<ImpactFlowNode>) {
  const hasPrediction = Boolean(
    data.prediction && data.prediction.patterns.length > 0,
  );

  return (
    <div
      title={data.path || data.label}
      className={cn(
        "flex max-w-[230px] items-center gap-1.5 rounded-lg border px-3 py-2 text-xs text-foreground shadow-xs transition-shadow",
        NODE_KIND_STYLES[data.kind].node,
        hasPrediction &&
          "outline-2 outline-dashed outline-offset-2 outline-amber-500/80 dark:outline-amber-400/80",
        selected && "ring-2 ring-ring",
      )}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="size-2! border-border! bg-muted-foreground/60!"
      />
      <span className="truncate font-mono text-[11px] font-medium">
        {data.displayLabel}
      </span>
      {data.isRoute ? (
        <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
          route
        </span>
      ) : null}
      {hasPrediction ? (
        <span
          aria-label="Past failures in this area"
          className="inline-flex shrink-0 items-center gap-1 rounded bg-amber-500/15 px-1 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-400/20 dark:text-amber-300"
        >
          <span
            aria-hidden
            className="size-1.5 rounded-full bg-amber-500 dark:bg-amber-400"
          />
          history
        </span>
      ) : null}
      {data.kind === "group" && data.memberCount !== undefined ? (
        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
          +{data.memberCount} files
        </span>
      ) : null}
      <Handle
        type="source"
        position={Position.Right}
        className="size-2! border-border! bg-muted-foreground/60!"
      />
    </div>
  );
}

const nodeTypes: NodeTypes = {
  impact: ImpactNode,
};

function mapViewEdgeToFlowEdge(edge: ViewEdge): Edge {
  if (edge.emphasis === "cycle") {
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      style: {
        stroke: "var(--destructive)",
        strokeWidth: 1.75,
      },
      markerEnd: {
        type: MarkerType.ArrowClosed,
        color: "var(--destructive)",
      },
    };
  }

  if (edge.emphasis === "secondary") {
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      style: {
        stroke: "var(--muted-foreground)",
        strokeWidth: 1.25,
        strokeDasharray: "4 4",
        opacity: 0.45,
      },
      markerEnd: {
        type: MarkerType.ArrowClosed,
        color: "var(--muted-foreground)",
      },
    };
  }

  return {
    id: edge.id,
    source: edge.source,
    target: edge.target,
    style: {
      stroke: "var(--foreground)",
      strokeWidth: 1.5,
      opacity: 0.7,
    },
    markerEnd: {
      type: MarkerType.ArrowClosed,
      color: "var(--foreground)",
    },
  };
}

interface ImpactGraphErrorBoundaryProps {
  children: ReactNode;
}

interface ImpactGraphErrorBoundaryState {
  hasError: boolean;
}

class ImpactGraphErrorBoundary extends Component<
  ImpactGraphErrorBoundaryProps,
  ImpactGraphErrorBoundaryState
> {
  constructor(props: ImpactGraphErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(): ImpactGraphErrorBoundaryState {
    return { hasError: true };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          className="rounded-xl border border-border bg-muted/40 px-4 py-6 text-center text-sm text-muted-foreground"
        >
          The impact graph could not be displayed.
        </div>
      );
    }
    return this.props.children;
  }
}

interface ImpactListViewProps {
  graph: ImpactGraphData;
  predictions?: Record<string, GraphNodePrediction>;
  onShowGraph: () => void;
}

function ImpactListView({
  graph,
  predictions,
  onShowGraph,
}: ImpactListViewProps) {
  const { changed, direct, indirectByDir } = useMemo(() => {
    const changedNodes: ImpactGraphNode[] = [];
    const directNodes: ImpactGraphNode[] = [];
    const indirectMap = new Map<string, ImpactGraphNode[]>();

    for (const node of graph.nodes) {
      if (node.category === "changed") {
        changedNodes.push(node);
      } else if (node.category === "direct_dependent") {
        directNodes.push(node);
      } else {
        const dirKey = node.directory || "(root)";
        const bucket = indirectMap.get(dirKey);
        if (bucket) {
          bucket.push(node);
        } else {
          indirectMap.set(dirKey, [node]);
        }
      }
    }

    const sortedIndirect = [...indirectMap.entries()].sort((a, b) =>
      a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
    );

    return {
      changed: changedNodes,
      direct: directNodes,
      indirectByDir: sortedIndirect,
    };
  }, [graph]);

  return (
    <div className="min-w-0 space-y-4 overflow-hidden rounded-xl border border-border bg-card/50 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 text-xs font-medium text-muted-foreground">
          Compact list view for small screens
        </p>
        <button
          type="button"
          onClick={onShowGraph}
          className="inline-flex h-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted/70"
        >
          Show graph
        </button>
      </div>

      {changed.length > 0 ? (
        <section className="min-w-0 space-y-1.5">
          <h4 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Changed files ({changed.length})
          </h4>
          <ul className="min-w-0 space-y-1">
            {changed.map((node) => {
              const hasHistory = Boolean(predictions?.[node.path]?.patterns.length);
              return (
                <li
                  key={node.id}
                  className={cn(
                    "flex min-w-0 items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 font-mono text-xs",
                    NODE_KIND_STYLES.changed.node,
                    hasHistory &&
                      "outline-1 outline-dashed outline-offset-1 outline-amber-500/80 dark:outline-amber-400/80",
                  )}
                >
                  <span className="min-w-0 truncate" title={node.path}>
                    {node.path}
                  </span>
                  {node.isRoute || hasHistory ? (
                    <span className="flex shrink-0 items-center gap-1 font-sans">
                      {node.isRoute ? (
                        <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium">
                          route
                        </span>
                      ) : null}
                      {hasHistory ? (
                        <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-400/20 dark:text-amber-300">
                          <span
                            aria-hidden
                            className="size-1.5 rounded-full bg-amber-500 dark:bg-amber-400"
                          />
                          history
                        </span>
                      ) : null}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {direct.length > 0 ? (
        <section className="min-w-0 space-y-1.5">
          <h4 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Direct dependents ({direct.length})
          </h4>
          <ul className="min-w-0 space-y-1">
            {direct.map((node) => {
              const hasHistory = Boolean(predictions?.[node.path]?.patterns.length);
              return (
                <li
                  key={node.id}
                  className={cn(
                    "flex min-w-0 items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 font-mono text-xs",
                    NODE_KIND_STYLES.direct.node,
                    hasHistory &&
                      "outline-1 outline-dashed outline-offset-1 outline-amber-500/80 dark:outline-amber-400/80",
                  )}
                >
                  <span className="min-w-0 truncate" title={node.path}>
                    {node.path}
                  </span>
                  {node.isRoute || hasHistory ? (
                    <span className="flex shrink-0 items-center gap-1 font-sans">
                      {node.isRoute ? (
                        <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium">
                          route
                        </span>
                      ) : null}
                      {hasHistory ? (
                        <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-400/20 dark:text-amber-300">
                          <span
                            aria-hidden
                            className="size-1.5 rounded-full bg-amber-500 dark:bg-amber-400"
                          />
                          history
                        </span>
                      ) : null}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {indirectByDir.length > 0 ? (
        <section className="min-w-0 space-y-2">
          <h4 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Indirect dependents by directory
          </h4>
          <div className="min-w-0 space-y-2">
            {indirectByDir.map(([dir, nodes]) => (
              <div
                key={dir}
                className={cn(
                  "min-w-0 overflow-hidden rounded-lg border p-2.5",
                  NODE_KIND_STYLES.group.node,
                )}
              >
                <div className="mb-1.5 flex min-w-0 items-center justify-between gap-2">
                  <span
                    className="min-w-0 truncate font-mono text-xs font-medium"
                    title={dir}
                  >
                    {dir}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                    +{nodes.length} files
                  </span>
                </div>
                <ul className="min-w-0 space-y-1">
                  {nodes.map((node) => {
                    const hasHistory = Boolean(
                      predictions?.[node.path]?.patterns.length,
                    );
                    return (
                      <li
                        key={node.id}
                        className="flex min-w-0 items-center justify-between gap-2 font-mono text-[11px] text-muted-foreground"
                      >
                        <span className="min-w-0 truncate" title={node.path}>
                          {node.label}
                        </span>
                        {node.isRoute || hasHistory ? (
                          <span className="flex shrink-0 items-center gap-1 font-sans">
                            {node.isRoute ? (
                              <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                                route
                              </span>
                            ) : null}
                            {hasHistory ? (
                              <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-400/20 dark:text-amber-300">
                                <span
                                  aria-hidden
                                  className="size-1.5 rounded-full bg-amber-500 dark:bg-amber-400"
                                />
                                history
                              </span>
                            ) : null}
                          </span>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

interface ImpactViewportSyncProps {
  containerRef: RefObject<HTMLDivElement | null>;
  view: ImpactGraphView;
  allBounds: GraphBounds;
  focusBounds: GraphBounds;
  fallbackHeight: number;
}

function ImpactViewportSync({
  containerRef,
  view,
  allBounds,
  focusBounds,
  fallbackHeight,
}: ImpactViewportSyncProps) {
  const { fitView, setViewport } = useReactFlow();
  const lastAppliedViewRef = useRef<ImpactGraphView | null>(null);

  useEffect(() => {
    if (lastAppliedViewRef.current === view) return;

    const frameId = window.requestAnimationFrame(() => {
      lastAppliedViewRef.current = view;

      const rect = containerRef.current?.getBoundingClientRect();
      const width =
        rect && rect.width > 0 ? rect.width : FALLBACK_CONTAINER_WIDTH;
      const height =
        rect && rect.height > 0 ? rect.height : fallbackHeight;

      const decision = computeViewportDecision(
        allBounds,
        focusBounds,
        width,
        height,
      );

      if (decision.mode === "fit") {
        void fitView(FIT_VIEW_OPTIONS);
      } else {
        void setViewport(decision.viewport);
      }
    });

    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [
    view,
    containerRef,
    allBounds,
    focusBounds,
    fallbackHeight,
    fitView,
    setViewport,
  ]);

  return null;
}

function ImpactGraphInner({
  graph,
  predictions,
}: {
  graph: ImpactGraphData | null;
  predictions?: Record<string, GraphNodePrediction>;
}) {
  const isSmallScreen = useMediaQuery("(max-width: 640px)");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [forceGraphView, setForceGraphView] = useState(false);
  const [expandedState, setExpandedState] = useState<{
    graphRef: ImpactGraphData | null;
    ids: Set<string>;
  }>({ graphRef: graph, ids: new Set() });
  const [selectedState, setSelectedState] = useState<{
    graphRef: ImpactGraphData | null;
    node: ViewNode | null;
  }>({ graphRef: graph, node: null });

  const expandedGroups =
    expandedState.graphRef === graph ? expandedState.ids : EMPTY_SET;
  const selectedNode =
    selectedState.graphRef === graph ? selectedState.node : null;

  const maxNodes =
    expandedGroups.size > 0 ? Number.POSITIVE_INFINITY : DEFAULT_MAX_NODES;

  const view = useMemo(
    () => buildImpactGraphView(graph, { maxNodes }),
    [graph, maxNodes],
  );

  const nodeById = useMemo(
    () => new Map(view.nodes.map((node) => [node.id, node])),
    [view.nodes],
  );

  const duplicatedLabels = useMemo(() => {
    const counts = new Map<string, number>();
    for (const node of view.nodes) {
      if (node.kind === "group") continue;
      counts.set(node.label, (counts.get(node.label) ?? 0) + 1);
    }
    const duplicated = new Set<string>();
    for (const [label, count] of counts) {
      if (count > 1) {
        duplicated.add(label);
      }
    }
    return duplicated;
  }, [view.nodes]);

  const hasPredictions = useMemo(
    () =>
      Boolean(
        predictions &&
          Object.values(predictions).some((entry) => entry.patterns.length > 0),
      ),
    [predictions],
  );

  const flowNodes = useMemo<ImpactFlowNode[]>(
    () =>
      view.nodes.map((node) => ({
        id: node.id,
        type: "impact",
        position: { x: node.x, y: node.y },
        data: {
          label: node.label,
          displayLabel: getNodeDisplayLabel(
            node,
            duplicatedLabels.has(node.label),
          ),
          kind: node.kind,
          isRoute: node.isRoute,
          path: node.path,
          memberCount: node.memberCount,
          prediction:
            node.kind !== "group" && predictions
              ? predictions[node.path]
              : undefined,
        },
      })),
    [view.nodes, duplicatedLabels, predictions],
  );

  const flowEdges = useMemo<Edge[]>(
    () => view.edges.map(mapViewEdgeToFlowEdge),
    [view.edges],
  );

  const allBounds = useMemo(
    () => computeNodesBounds(view.nodes),
    [view.nodes],
  );

  const focusBounds = useMemo(() => {
    const primaryNodes = view.nodes.filter(
      (node) => node.tier === 0 || node.tier === 1,
    );
    return computeNodesBounds(
      primaryNodes.length > 0 ? primaryNodes : view.nodes,
    );
  }, [view.nodes]);

  const desiredHeightPx = Math.min(
    MAX_GRAPH_HEIGHT_PX,
    Math.max(
      MIN_GRAPH_HEIGHT_PX,
      Math.ceil(allBounds.height + GRAPH_VERTICAL_PADDING_PX),
    ),
  );

  const initialDecision = useMemo(
    () =>
      computeViewportDecision(
        allBounds,
        focusBounds,
        FALLBACK_CONTAINER_WIDTH,
        desiredHeightPx,
      ),
    [allBounds, focusBounds, desiredHeightPx],
  );

  const handleNodeClick: NodeMouseHandler<ImpactFlowNode> = useCallback(
    (_event, node) => {
      const viewNode = nodeById.get(node.id);
      if (!viewNode) return;

      setSelectedState({ graphRef: graph, node: viewNode });

      if (viewNode.kind === "group") {
        setExpandedState((prev) => {
          const next = new Set(prev.graphRef === graph ? prev.ids : []);
          if (next.has(viewNode.id)) {
            next.delete(viewNode.id);
          } else {
            next.add(viewNode.id);
          }
          return { graphRef: graph, ids: next };
        });
      }
    },
    [graph, nodeById],
  );

  if (view.status === "empty") {
    return (
      <div className="rounded-xl border border-border bg-muted/40 px-4 py-8 text-center text-sm text-muted-foreground">
        {view.notices.length > 0
          ? view.notices.join(" ")
          : "No impact graph is available for this analysis."}
      </div>
    );
  }

  const showListView = isSmallScreen && !forceGraphView;
  const selectedPrediction =
    selectedNode && selectedNode.kind !== "group" && predictions
      ? (predictions[selectedNode.path] ?? null)
      : null;

  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            {LEGEND_KINDS.map((kind) => (
              <span key={kind} className="inline-flex items-center gap-1.5">
                <span
                  className={cn(
                    "size-3 rounded-sm border",
                    NODE_KIND_STYLES[kind].swatch,
                  )}
                />
                {NODE_KIND_STYLES[kind].label}
              </span>
            ))}
            {hasPredictions ? (
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-flex size-3 items-center justify-center rounded-sm border border-dashed border-amber-500 bg-amber-500/15 dark:border-amber-400 dark:bg-amber-400/20">
                  <span className="size-1.5 rounded-full bg-amber-500 dark:bg-amber-400" />
                </span>
                Past failures here
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-muted-foreground">
            <span>Changed: {view.counts.changed}</span>
            <span>Direct: {view.counts.direct}</span>
            <span>Indirect: {view.counts.indirect}</span>
            <span>Routes: {view.counts.routes}</span>
            {expandedGroups.size > 0 && !showListView ? (
              <button
                type="button"
                onClick={() =>
                  setExpandedState({ graphRef: graph, ids: new Set() })
                }
                className="rounded-md border border-border bg-background px-2 py-0.5 font-sans text-[11px] font-medium text-foreground transition-colors hover:bg-muted/70"
              >
                Collapse groups
              </button>
            ) : null}
            {isSmallScreen && forceGraphView ? (
              <button
                type="button"
                onClick={() => setForceGraphView(false)}
                className="rounded-md border border-border bg-background px-2 py-0.5 font-sans text-[11px] font-medium text-foreground transition-colors hover:bg-muted/70"
              >
                Show list
              </button>
            ) : null}
          </div>
        </div>

        {view.notices.length > 0 ? (
          <div className="space-y-0.5 text-xs text-muted-foreground">
            {view.notices.map((notice) => (
              <p key={notice}>{notice}</p>
            ))}
          </div>
        ) : null}
      </div>

      {showListView && graph ? (
        <ImpactListView
          graph={graph}
          predictions={predictions}
          onShowGraph={() => setForceGraphView(true)}
        />
      ) : (
        <div
          ref={containerRef}
          style={{
            height: `max(${MIN_GRAPH_HEIGHT_PX}px, min(70vh, ${desiredHeightPx}px))`,
          }}
          className="relative w-full rounded-xl border overflow-hidden bg-background"
        >
          <ReactFlow
            nodes={flowNodes}
            edges={flowEdges}
            nodeTypes={nodeTypes}
            onNodeClick={handleNodeClick}
            onPaneClick={() => setSelectedState({ graphRef: graph, node: null })}
            defaultViewport={initialDecision.viewport}
            minZoom={0.1}
            maxZoom={2}
            panOnScroll
            zoomOnPinch
            nodesDraggable={false}
            nodesConnectable={false}
            onlyRenderVisibleElements={view.nodes.length > 80}
          >
            <ImpactViewportSync
              containerRef={containerRef}
              view={view}
              allBounds={allBounds}
              focusBounds={focusBounds}
              fallbackHeight={desiredHeightPx}
            />
            <MiniMap pannable zoomable />
            <Controls showInteractive={false} />
            <Background />
          </ReactFlow>

          {selectedNode ? (
            <aside
              aria-label="Selected node details"
              className="absolute top-3 right-3 z-10 w-72 max-w-[calc(100%-1.5rem)] rounded-xl border border-border bg-card/95 p-3.5 text-xs shadow-sm backdrop-blur-sm"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate font-mono text-xs font-semibold text-foreground">
                    {selectedNode.label}
                  </p>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    <span
                      className={cn(
                        "rounded border px-1.5 py-0.5 text-[10px] font-medium",
                        NODE_KIND_STYLES[selectedNode.kind].node,
                      )}
                    >
                      {NODE_KIND_STYLES[selectedNode.kind].label}
                    </span>
                    {selectedNode.isRoute ? (
                      <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                        route
                      </span>
                    ) : null}
                    {selectedNode.kind === "group" &&
                    selectedNode.memberCount !== undefined ? (
                      <span className="font-mono text-[10px] text-muted-foreground">
                        +{selectedNode.memberCount} files
                      </span>
                    ) : null}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setSelectedState({ graphRef: graph, node: null })
                  }
                  aria-label="Close node details"
                  className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  <X className="size-3.5" />
                </button>
              </div>

              <dl className="mt-3 space-y-2 border-t border-border/70 pt-2.5">
                <div>
                  <dt className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Path
                  </dt>
                  <dd className="mt-0.5 break-all font-mono text-[11px] text-foreground">
                    {selectedNode.path || "(root)"}
                  </dd>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <dt className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Kind
                    </dt>
                    <dd className="mt-0.5 text-foreground">
                      {NODE_KIND_STYLES[selectedNode.kind].label}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Tier
                    </dt>
                    <dd className="mt-0.5 text-foreground">
                      {tierLabel(selectedNode.tier)}
                    </dd>
                  </div>
                </div>
              </dl>

              {selectedPrediction && selectedPrediction.patterns.length > 0 ? (
                <div className="mt-3 space-y-2 border-t border-border/70 pt-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[10px] font-semibold uppercase tracking-wider text-amber-800 dark:text-amber-300">
                      Past failures here
                    </p>
                    <span className="font-mono text-[10px] text-muted-foreground">
                      Informational
                    </span>
                  </div>
                  <ul className="max-h-44 space-y-1.5 overflow-y-auto">
                    {selectedPrediction.patterns.map((pattern, index) => (
                      <li
                        key={`${pattern.patternId}-${index}`}
                        className="space-y-0.5 rounded-lg border border-amber-500/30 bg-amber-500/5 px-2 py-1.5"
                      >
                        <p className="font-medium leading-snug text-foreground">
                          {pattern.failureMode}
                        </p>
                        <p className="font-mono text-[10px] text-muted-foreground">
                          {pattern.occurrenceCount}{" "}
                          {pattern.occurrenceCount === 1
                            ? "occurrence"
                            : "occurrences"}{" "}
                          · {Math.round(pattern.likelihoodScore * 100)}%
                          likelihood
                        </p>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </aside>
          ) : null}
        </div>
      )}
    </div>
  );
}

export function ImpactGraph({
  graph,
  predictions,
}: {
  graph: ImpactGraphData | null;
  predictions?: Record<string, GraphNodePrediction>;
}) {
  return (
    <ImpactGraphErrorBoundary>
      <ImpactGraphInner graph={graph} predictions={predictions} />
    </ImpactGraphErrorBoundary>
  );
}
