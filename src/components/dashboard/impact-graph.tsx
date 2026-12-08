"use client";

import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeMouseHandler,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { X } from "lucide-react";

import {
  buildImpactGraphView,
  DEFAULT_MAX_NODES,
  type ViewEdge,
  type ViewNode,
  type ViewNodeKind,
  type ViewTier,
} from "@/lib/analysis/impact/graph-view";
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
};

type ImpactFlowNode = Node<ImpactNodeData, "impact">;

const EMPTY_SET: ReadonlySet<string> = new Set();

const FIT_VIEW_OPTIONS = { padding: 0.15 };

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

const NODE_KIND_STYLES: Record<ViewNodeKind, string> = {
  changed: "border-risk-blocked/40 bg-risk-blocked/10",
  direct: "border-risk-review/40 bg-risk-review/10",
  indirect: "border-border bg-muted/40",
  group: "border-dashed border-border bg-muted/40",
};

const NODE_KIND_LABELS: Record<ViewNodeKind, string> = {
  changed: "Changed",
  direct: "Direct",
  indirect: "Indirect",
  group: "Group",
};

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
  return (
    <div
      title={data.path || data.label}
      className={cn(
        "flex max-w-[230px] items-center gap-1.5 rounded-lg border px-3 py-2 text-xs text-foreground shadow-xs transition-shadow",
        NODE_KIND_STYLES[data.kind],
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
  onShowGraph: () => void;
}

function ImpactListView({ graph, onShowGraph }: ImpactListViewProps) {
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
            {changed.map((node) => (
              <li
                key={node.id}
                className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-risk-blocked/40 bg-risk-blocked/10 px-2.5 py-1.5 font-mono text-xs"
              >
                <span className="min-w-0 truncate" title={node.path}>
                  {node.path}
                </span>
                {node.isRoute ? (
                  <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 font-sans text-[10px] font-medium">
                    route
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {direct.length > 0 ? (
        <section className="min-w-0 space-y-1.5">
          <h4 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Direct dependents ({direct.length})
          </h4>
          <ul className="min-w-0 space-y-1">
            {direct.map((node) => (
              <li
                key={node.id}
                className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-risk-review/40 bg-risk-review/10 px-2.5 py-1.5 font-mono text-xs"
              >
                <span className="min-w-0 truncate" title={node.path}>
                  {node.path}
                </span>
                {node.isRoute ? (
                  <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 font-sans text-[10px] font-medium">
                    route
                  </span>
                ) : null}
              </li>
            ))}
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
                className="min-w-0 overflow-hidden rounded-lg border border-dashed border-border bg-muted/40 p-2.5"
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
                  {nodes.map((node) => (
                    <li
                      key={node.id}
                      className="flex min-w-0 items-center justify-between gap-2 font-mono text-[11px] text-muted-foreground"
                    >
                      <span className="min-w-0 truncate" title={node.path}>
                        {node.label}
                      </span>
                      {node.isRoute ? (
                        <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 font-sans text-[10px] font-medium text-foreground">
                          route
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

function ImpactGraphInner({ graph }: { graph: ImpactGraphData | null }) {
  const isSmallScreen = useMediaQuery("(max-width: 640px)");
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
        },
      })),
    [view.nodes, duplicatedLabels],
  );

  const flowEdges = useMemo<Edge[]>(
    () => view.edges.map(mapViewEdgeToFlowEdge),
    [view.edges],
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

  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2.5 rounded-sm border border-risk-blocked/40 bg-risk-blocked/10" />
              Changed
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2.5 rounded-sm border border-risk-review/40 bg-risk-review/10" />
              Direct
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2.5 rounded-sm border border-border bg-muted/40" />
              Indirect
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2.5 rounded-sm border border-dashed border-border bg-muted/40" />
              Group
            </span>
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
          onShowGraph={() => setForceGraphView(true)}
        />
      ) : (
        <div className="relative h-[min(70vh,640px)] w-full rounded-xl border overflow-hidden bg-background">
          <ReactFlow
            nodes={flowNodes}
            edges={flowEdges}
            nodeTypes={nodeTypes}
            onNodeClick={handleNodeClick}
            onPaneClick={() => setSelectedState({ graphRef: graph, node: null })}
            fitView
            fitViewOptions={FIT_VIEW_OPTIONS}
            minZoom={0.1}
            maxZoom={2}
            panOnScroll
            zoomOnPinch
            nodesDraggable={false}
            nodesConnectable={false}
            onlyRenderVisibleElements={view.nodes.length > 80}
          >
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
                        NODE_KIND_STYLES[selectedNode.kind],
                      )}
                    >
                      {NODE_KIND_LABELS[selectedNode.kind]}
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
                      {NODE_KIND_LABELS[selectedNode.kind]}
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
            </aside>
          ) : null}
        </div>
      )}
    </div>
  );
}

export function ImpactGraph({ graph }: { graph: ImpactGraphData | null }) {
  return (
    <ImpactGraphErrorBoundary>
      <ImpactGraphInner graph={graph} />
    </ImpactGraphErrorBoundary>
  );
}
