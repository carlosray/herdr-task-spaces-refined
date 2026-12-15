// Drag geometry stays in window pixels. The displayed cards can animate without
// moving the hit thresholds under the pointer.
const contains = (bounds, point) => bounds && point &&
  point.x >= bounds.x && point.x < bounds.x + bounds.width &&
  point.y >= bounds.y && point.y < bounds.y + bounds.height;

export class SpaceDrag {
  constructor() {
    this.heights = new Map();
    this.groups = new Map();
  }

  measure(id, size) {
    this.heights.set(id, size.height);
  }

  observe(machine, blocks) {
    this.groups.set(machine, blocks);
    const pending = this.pending;
    if (pending && pending.group === machine && !this.sameOrder(pending.blocks, blocks)) {
      this.pending = null;
      this.orderPublished = true;
    }
  }

  sameOrder(before, after) {
    return before.length === after.length && before.every((block, i) => block.native === after[i].native);
  }

  get preview() {
    return this.pending ?? this.current;
  }

  begin(space, event, scroll, zoom, group = space.machine ?? null) {
    this.suppressClick = false;
    if (this.pending) return;
    this.current = null;
    const blocks = this.groups.get(group) ?? [];
    const from = blocks.findIndex(block => block.id === space.id);
    if (from < 0 || blocks.length < 2 || blocks[from].reorderable === false || !event.bounds || !event.position) return;
    const sizes = blocks.map(block => {
      const heights = block.parts.map(id => this.heights.get(id));
      return heights.every(height => height > 0) ? heights.reduce((a,b) => a+b, 0) + block.gap * zoom : 0;
    });
    if (sizes.some(size => !size)) return;
    // The title is the first row, below the card's 4px top inset.
    const top = event.bounds.y - 4 * zoom - sizes.slice(0, from).reduce((a,b) => a+b, 0);
    let next = top;
    const centers = sizes.map(size => {
      const center = next + size / 2;
      next += size;
      return center;
    });
    this.current = {space, group, from, blocks, centers, top, bottom: next, size: sizes[from],
      start: event.position, scroll, zoom, grab: event.position.y - event.bounds.y, active: false, target: null};
  }

  update(event, scroll) {
    const d = this.current, point = event.position;
    if (!d || !point || !event.bounds) return false;
    // Use vertical movement. A sideways click across a long title is not a reorder.
    if (!d.active && Math.abs(point.y - d.start.y) < 6 * d.zoom) return false;
    const previous = d.target;
    const wasActive = d.active;
    d.active = true;
    const travel = (scroll - d.scroll) * d.zoom;
    const pointer = point.y + travel;
    d.target = null;
    if (contains(event.bounds, point) && pointer >= d.top && pointer < d.bottom) {
      const center = d.centers[d.from] + pointer - d.start.y;
      let to = d.from;
      while (to + 1 < d.blocks.length && center > d.centers[to + 1]) to++;
      while (to > 0 && center < d.centers[to - 1]) to--;
      d.target = to;
      d.previewTop = Math.max(0, Math.min(event.bounds.height / d.zoom - 34,
        (point.y - event.bounds.y - d.grab) / d.zoom));
    }
    return !wasActive || previous !== d.target || d.target !== null;
  }

  lift(id) {
    const d = this.preview;
    return d?.target != null && d.space.id === id;
  }

  shift(id) {
    const d = this.preview;
    if (d?.target == null) return 0;
    const i = d.blocks.findIndex(block => block.id === id);
    if (i > d.from && i <= d.target) return -d.size / d.zoom;
    if (i >= d.target && i < d.from) return d.size / d.zoom;
    return 0;
  }

  clear() {
    const active = Boolean(this.current?.active);
    this.current = null;
    this.suppressClick = active;
    return active;
  }

  drop(event, scroll, nativeSpaces) {
    if (!this.current) return null;
    this.update(event, scroll);
    const d = this.current;
    this.clear();
    if (d.target === null || d.target === d.from) return null;
    const machine = d.space.machine ?? null;
    const current = this.groups.get(d.group) ?? [];
    if (!this.sameOrder(d.blocks, current)) return null;
    if (d.group !== machine) {
      const order = d.blocks.map(block => block.orderKey);
      order.splice(d.target, 0, order.splice(d.from, 1)[0]);
      this.pending = d;
      return {order};
    }
    const id = d.blocks[d.from].native, target = d.blocks[d.target].native;
    const from = nativeSpaces.findIndex(space => space.id === id && (space.machine ?? null) === machine);
    const to = nativeSpaces.findIndex(space => space.id === target && (space.machine ?? null) === machine);
    if (from < 0 || to < 0 || Math.sign(to - from) !== Math.sign(d.target - d.from)) return null;
    // Keep the gap on screen until the host publishes its reordered layout.
    this.pending = d;
    // Herdr takes a one-based position in its full native list, including other hosts.
    return {id, index: to + 1};
  }
}
