import type { Block } from "./store.ts";
type Tool = Extract<Block, {kind:"tool"}>;
type Row = Block | {kind:"tools"; items: Tool[]};

export function groupTools(blocks: Block[], offset = 0) {
  const rows: {key:number; block:Row}[] = [];
  for (let i=0; i<blocks.length; ) {
    const key = i-offset;
    const first = blocks[i++]!;
    if (first.kind !== "tool" || !first.done || first.isError) {
      rows.push({key,block:first});
      continue;
    }
    const items = [first];
    // 不跨前插的页边界，保留正在查看的展开状态。
    while (i < blocks.length && i !== offset) {
      const next = blocks[i];
      if (next?.kind !== "tool" || !next.done || next.isError) break;
      items.push(next);
      i++;
    }
    rows.push({key,block:items.length === 1 ? first : {kind:"tools", items}});
  }
  return rows;
}
export function toolSummary(items: Tool[]) {
  const counts = new Map<string,number>();
  for (const item of items) counts.set(item.toolName, (counts.get(item.toolName) ?? 0)+1);
  const duration = items.every(t => t.durationMs != null) ? " · 合计 " + (items.reduce((n,t)=>n+t.durationMs!,0)/1000).toFixed(1) + "s" : "";
  return Array.from(counts, ([name,n])=>name+" ×"+n).join(" · ") + duration;
}
