import type { AxNode, Diff, Snapshot } from "./types.ts";

function sameNode(a: AxNode, b: AxNode): boolean {
  return a.role === b.role && a.name === b.name &&
    (a.value ?? "") === (b.value ?? "") &&
    !!a.disabled === !!b.disabled && !!a.checked === !!b.checked &&
    !!a.expanded === !!b.expanded && !!a.focused === !!b.focused;
}

/** Compact diff between two snapshots. Pure function — unit tested. */
export function diffSnapshots(prev: Snapshot | null, next: Snapshot): Diff {
  const prevMap = new Map((prev?.nodes ?? []).map((n) => [n.ref, n]));
  const added: AxNode[] = [], changed: AxNode[] = [], removed: string[] = [];
  for (const node of next.nodes) {
    const before = prevMap.get(node.ref);
    if (!before) added.push(node);
    else {
      prevMap.delete(node.ref); // leftovers in prevMap are the removed refs
      if (!sameNode(before, node)) changed.push(node);
    }
  }
  for (const ref of prevMap.keys()) removed.push(ref);
  const dialogAdded = added.some((n) => n.role === "dialog" || n.role === "alertdialog");
  return {
    rev: next.rev,
    baseRev: prev?.rev ?? 0,
    added, removed, changed,
    url: prev && prev.url !== next.url ? next.url : undefined,
    title: prev && prev.title !== next.title ? next.title : undefined,
    priority: dialogAdded ? "interrupt" : "normal",
    reason: dialogAdded ? "dialog appeared" : undefined,
  };
}

/** Merge a burst of diffs into one (coalescing window in SessionManager). */
export function mergeDiffs(diffs: Diff[]): Diff {
  if (diffs.length === 1) return diffs[0];
  const added = new Map<string, AxNode>(), changed = new Map<string, AxNode>();
  const removed = new Set<string>();
  let url: string | undefined, title: string | undefined;
  let priority: Diff["priority"] = "normal";
  const reasons: string[] = [];
  for (const d of diffs) {
    for (const n of d.added) { added.set(n.ref, n); removed.delete(n.ref); }
    for (const n of d.changed) if (!added.has(n.ref)) changed.set(n.ref, n);
    for (const r of d.removed) { added.delete(r); changed.delete(r); removed.add(r); }
    if (d.url) url = d.url;
    if (d.title) title = d.title;
    if (d.priority === "interrupt") { priority = "interrupt"; if (d.reason) reasons.push(d.reason); }
  }
  return {
    rev: diffs[diffs.length - 1].rev, baseRev: diffs[0].baseRev,
    added: [...added.values()], removed: [...removed], changed: [...changed.values()],
    url, title, priority, reason: reasons.join("; ") || undefined,
  };
}

export function formatSnapshot(s: Snapshot): string {
  const lines = [`url: ${s.url}  title: ${s.title}  rev: ${s.rev}`];
  for (const n of s.nodes) {
    const bits = [`[${n.ref}] ${n.role} "${n.name}"`];
    if (n.value) bits.push(`value="${n.value}"`);
    if (n.disabled) bits.push("disabled");
    if (n.checked) bits.push("checked");
    if (n.expanded) bits.push("expanded");
    if (n.focused) bits.push("focused");
    lines.push(bits.join(" "));
  }
  return lines.join("\n");
}

export function formatDiff(d: Diff): string {
  const parts: string[] = [`rev ${d.baseRev}->${d.rev}`];
  if (d.url) parts.push(`url=${d.url}`);
  for (const n of d.added) parts.push(`+ [${n.ref}] ${n.role} "${n.name}"`);
  for (const n of d.changed) parts.push(`~ [${n.ref}] ${n.role} "${n.name}"${n.value ? ` value="${n.value}"` : ""}`);
  for (const r of d.removed) parts.push(`- [${r}]`);
  if (d.priority === "interrupt") parts.push(`INTERRUPT: ${d.reason ?? ""}`);
  return parts.join("\n");
}
