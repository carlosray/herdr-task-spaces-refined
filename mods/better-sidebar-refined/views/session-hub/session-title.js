// A tab's display name (and AgentInfo.tab_name) can be just its position.
// Only real names may become durable titles on restore. A terminal title
// follows the live program and never renames the tab or another split pane.
export function resolveSessionTitle(tab, terminal, pane, agent) {
  const text = value => typeof value === "string" ? value.trim() : "";
  if (tab?.named && text(tab.name)) return { title: tab.name, titleSource: "tab" };

  const paneName = text(pane?.name) || text(agent?.pane_name);
  if (paneName) return { title: paneName, titleSource: "pane" };

  const labels = terminal?.labels ?? {};
  const program = pane?.program ?? terminal?.program ?? agent?.program;
  const shell = program?.shell && !agent?.app && !program.agent;
  // A recovered shell may still have the last agent's launch labels.
  const label = text(labels["session.title"]);
  if (label && (!shell || (labels["cli.started"] && !labels["agent.tool"])))
    return { title: label, titleSource: "label" };

  const live = [terminal?.title, agent?.title, pane?.title]
    .map(text).find(value => value && value !== terminal?.address && !/^\d+$/.test(value));
  const display = text(tab?.name);
  const ordinary = !/^\d+$/.test(display) ? display : "";
  const title = live || ordinary || text(program?.name) || text(terminal?.name)
    || text(labels["agent.tool"]) || text(terminal?.template) || "Terminal";
  return { title, titleSource: "fallback" };
}
