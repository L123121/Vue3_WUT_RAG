/**
 * 图谱视图布局（2026-12-26 从 KnowledgeGraph.vue 抽出）
 *
 * 确定性环形布局：锚点居中，关联节点按跳数分环。不用随机力导向——
 * 同一份探索结果每次渲染位置一致，便于截图比对与视觉回归。
 *
 * 纯函数、无 Vue 依赖，可单测。
 */

const VIEW_WIDTH = 480;
const VIEW_HEIGHT = 420;
const CENTER = { x: VIEW_WIDTH / 2, y: 210 };
// 环半径：0=锚点，1/2/3=由近到远的关联层
const RING_RADII = [0, 110, 200, 280];
const Y_SQUASH = 0.72; // 纵向压扁，避免宽屏视图里节点贴边
const MAX_LABEL_CHARS = 8;

/** 从探索结果项里取节点字段（兼容 { node: {...} } 与扁平两种形状） */
const nodeOf = (item) => ({
  id: item.node?.id || item.id,
  name: item.node?.name || item.name,
  type: item.node?.type || item.type,
  domain: item.node?.domain || item.domain,
  docId: item.node?.docId || item.docId || '',
  score: item.score,
});

/**
 * 计算节点坐标：锚点居中，其余按环内序号等分角度。
 * @param {Array} nodes 含 ring 字段的节点列表（ring=0 为锚点）
 */
export function layoutNodes(nodes) {
  return nodes.map((node) => {
    if (node.ring === 0) return { ...node, x: CENTER.x, y: CENTER.y };
    const sameRing = nodes.filter((item) => item.ring === node.ring);
    const ringIndex = sameRing.findIndex((item) => item.id === node.id);
    const angle = (2 * Math.PI * ringIndex) / Math.max(sameRing.length, 1) + node.ring * 0.7;
    const radius = RING_RADII[Math.min(node.ring, RING_RADII.length - 1)];
    return {
      ...node,
      x: CENTER.x + radius * Math.cos(angle),
      y: CENTER.y + radius * Y_SQUASH * Math.sin(angle),
    };
  });
}

/**
 * 由推理路径推导视图连线。
 *
 * 每项 path 是锚点到该节点的关系链：首段接锚点，次段接首段终点。
 * 中转节点可能被后端 relScore 过滤掉而不在视图里，此时直连锚点保底不断图。
 * 同一对端点只画一条线（多路径命中同节点时避免重叠描边）。
 */
export function deriveEdges(anchorId, related, viewNodes) {
  const edges = [];
  const drawn = new Set();
  const pushEdge = (from, to, step) => {
    if (!from || !to || from === to) return;
    const key = `${from}>${to}`;
    if (drawn.has(key)) return;
    drawn.add(key);
    edges.push({ from, to, relation: step.relation, reason: step.reason, weight: step.weight });
  };

  for (const item of related) {
    const path = item.path || [];
    if (!path.length) continue;
    const targetId = item.node?.id || item.id;
    const first = path[0];
    // direction=out 时首段起点是锚点、终点是中转；in 时相反
    const midName = first.direction === 'out' ? first.toName : first.fromName;
    const midNode = viewNodes.find((node) => node.name === midName && node.id !== targetId);

    if (!midNode) {
      pushEdge(anchorId, targetId, first);
      continue;
    }
    pushEdge(anchorId, midNode.id, first);
    if (path.length >= 2) pushEdge(midNode.id, targetId, path[1]);
  }
  return edges;
}

/**
 * 把三态检索的 found 结果投影为可渲染的图视图。
 * @returns {{nodes: Array, edges: Array}|null} 非 found 或无锚点时返回 null
 */
export function buildGraphView(searchResult) {
  if (!searchResult || searchResult.state !== 'found' || !searchResult.anchor) return null;
  const anchor = searchResult.anchor;
  const related = searchResult.nodes || [];

  const seen = new Set();
  const raw = [];
  const push = (node, ring) => {
    if (!node?.id || seen.has(node.id)) return;
    seen.add(node.id);
    raw.push({ ...node, ring });
  };
  push(anchor, 0);
  for (const item of related) push(nodeOf(item), 1);

  const nodes = layoutNodes(raw);
  return { nodes, edges: deriveEdges(anchor.id, related, nodes) };
}

export const truncateLabel = (name) => {
  const text = String(name || '');
  return text.length > MAX_LABEL_CHARS ? `${text.slice(0, MAX_LABEL_CHARS)}…` : text;
};

export const GRAPH_VIEWBOX = `0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`;
export const ANCHOR_RADIUS = 22;
export const NODE_RADIUS = 16;
