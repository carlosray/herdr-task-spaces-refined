import { layout, machines, run, shared, setShared, spaces } from "herdr";
import { mixedSpaceRows, spaceHostGroups, taskRows } from "./tree-model.js";
import { findNode } from "./find-node.js";
import { REVEAL_CURRENT } from "./ui.js";
import { ARCHIVE_PREVIEW } from "./session-hub/model.js";

// Use the same logical roots as Spaces, including folded tasks and legacy
// worktrees. A projected task header is not itself a native selection target.
function orderedTasks(all) {
  const hosts = shared("task-spaces.hosts") ?? {};
  const roots = taskRows(all.map((w,i)=>({w,i})),hosts,new Set()).filter(row=>!row.tree);
  const groups = spaceHostGroups(roots, machines().map(m=>m.name).filter(Boolean));
  if (shared("better-sidebar.host-grouping") === "grouped") return groups.flatMap(g=>g.rows);
  return mixedSpaceRows(groups, shared("better-sidebar.mixed-order") ?? []);
}

export class SpaceNavigation {
  constructor() { this.lastMember = new Map(); }

  move(step) {
    const all = spaces(), current = all.find(s=>s.active);
    if (!current) return;
    const rows = orderedTasks(all);
    const index = rows.findIndex(row=>row.members.includes(current.id));
    if (index < 0 || rows.length < 2) return;
    const target = rows[(index + step + rows.length) % rows.length];
    const byId = new Map(all.map(s=>[s.id,s]));
    const candidates = target.members.map(id=>byId.get(id)).filter(Boolean);
    const dest = candidates.find(s=>s.id===this.lastMember.get(target.w.id)) ??
      candidates.find(s=>s.tabs.length) ?? candidates[0];
    if (!dest) return;
    this.lastMember.set(rows[index].w.id,current.id);
    run("space.select",{id:dest.id});
    if (shared(ARCHIVE_PREVIEW)) setShared(ARCHIVE_PREVIEW,null);
    const sidebar = findNode(layout(),"sidebar");
    if (sidebar && !sidebar.hidden && (sidebar.size?.px ?? 268)>=160)
      setShared(REVEAL_CURRENT,{space:dest.id,navigation:true,requestId:"nav-"+Date.now()+"-"+dest.id});
  }
}
