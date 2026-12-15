// Keep this catalogue in sync with the copies in Task Spaces and Better Config.
export const HOST_MARKS = "better-sidebar.host-marks";

const GLYPH_LABELS = {
  glyph: "Layers",
  monitor: "Monitor",
  server: "Server",
  terminal: "Terminal",
  "computer": "Desktop tower",
  "laptop": "Laptop",
  "network": "Network",
  "cloud": "Cloud",
  "database": "Database",
  "hard-drive": "Drive",
  "cpu": "Processor",
  "memory": "Memory",
  "router": "Router",
  "wifi": "Wi-Fi",
  "globe": "Globe",
  "box": "Box",
  "boxes": "Cluster",
  "container": "Container",
  "circuit-board": "Circuit board",
  "command": "Command",
  "shield": "Shield",
  "lock": "Lock",
  "wrench": "Wrench",
  "build": "Build",
  "beaker": "Lab",
  "workflow": "Workflow",
  "archive": "Archive",
  "radio": "Radio",
  "satellite": "Satellite",
  "bolt": "Lightning",
};

export const HOST_MARK_CHOICES = {
  host: "Device",
  ...GLYPH_LABELS,
  mono: "Dot",
  ring: "Ring",
  none: "None",
};

const hostIconAsset = name => `mods/better-sidebar-refined/icons/${name}.svg`;

export function hostLabel(machine) {
  return machine === "ivm" ? "IVM" : machine ?? "Local";
}

export function hostMarkIcon(mark, machine) {
  switch (mark) {
    case "host": return hostIconAsset(machine ? "server" : "monitor");
    case "mono": return hostIconAsset("host-dot");
    case "ring": return hostIconAsset("host-ring");
    case "glyph": return hostIconAsset("layers");
    case "monitor":
    case "server":
    case "terminal": return hostIconAsset(mark);
    default: return Object.hasOwn(GLYPH_LABELS, mark) ? hostIconAsset(`host-${mark}`) : null;
  }
}

export function resolveHostMark(marks, machine) {
  const mark = marks?.[machine ?? "local"];
  return Object.hasOwn(HOST_MARK_CHOICES, mark) ? mark : machine ? "server" : "host";
}
