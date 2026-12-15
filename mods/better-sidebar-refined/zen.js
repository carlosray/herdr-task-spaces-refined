import { layout, spaces, shared, setShared, run } from "herdr";

export function toggleZen() {
  const prior = shared("refined.zen");
  const space = spaces().find(row=>row.active)?.id;
  const sidebar = layout().children.find(node=>node.id==="sidebar");
  const panel = layout().children.find(node=>node.id==="panel");
  if (!sidebar || !panel) return;
  if (!prior) setShared("refined.zen",{space,sidebar:!sidebar.hidden,panel:!panel.hidden});
  for (const id of ["sidebar","panel"]) {
    const visible = prior?.[id] && (id!=="panel" || prior.space===space);
    run(visible ? "layout.show" : "layout.hide",{id});
  }
  if (prior) setShared("refined.zen",null);
}

// Capture intent in the event turn, even if a different Space is active by the next frame.
export function rememberPanel(value) {
  const space=spaces().find(s=>s.active)?.id;
  if(!space || shared("refined.zen"))return;
  const selected=layout().children.find(node=>node.id==="panel")?.children
    ?.find(node=>node.id==="panel-inset")?.children?.find(node=>node.id==="panel-body")?.active;
  setShared("refined.panelChoices",{...(shared("refined.panelChoices")??{}),
    [space]:value===true?(selected || "merge-requests"):value});
}
