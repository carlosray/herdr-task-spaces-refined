import { resolveSessionTitle } from "./session-title.js";
// Notifications and mute state stay active independently of visible chrome.
import { div } from "gpui-kit";
import { appHome, readTextFile, spaces, panes, terminals, focused, checking,
  window, settings, shared, setShared, playSound, notify } from "herdr";
import { ATTENTION_PREFS, MUTED_SESSIONS, AttentionTransitions, silenced } from "./attention-policy.js";

export class WorkspaceStatus {
  init(_props, cx) {
    if (checking()) return;
    this.transitions = new AttentionTransitions();
    this.defaultSounds = true;
    cx.spawn(async () => {
      try {
        const saved = JSON.parse(await readTextFile(appHome() + '/data/task-spaces-refined-attention.json'));
        this.defaultSounds = saved?.sounds !== false;
      } catch {
        // Source previews and older installations lack a saved sound preference.
      }
    });
    this.observe();
    cx.timer.every(350, () => this.observe());
  }

  observe() {
    const all = terminals();
    const preference = shared(ATTENTION_PREFS) ?? {};
    const ps = panes().filter(p => p.terminal);
    const placed = new Set(ps.map(p => p.terminal));
    const owned = new Set(placed);
    const children = new Map();
    for (const terminal of all) {
      if (terminal.state !== 'live' || !terminal.parent) continue;
      if (!children.has(terminal.parent)) children.set(terminal.parent, []);
      children.get(terminal.parent).push(terminal.address);
    }
    for (const address of owned)
      for (const child of children.get(address) ?? []) owned.add(child);

    const muted = Object.fromEntries(all.filter(t => t.state === 'live' && silenced(t, preference))
      .map(t => [t.address, true]));
    if (JSON.stringify(this.muted) !== JSON.stringify(muted)) {
      this.muted = muted;
      setShared(MUTED_SESSIONS, muted);
    }

    const here = focused();
    const visible = new Set();
    if (window()?.active && here) {
      if (here.agent) visible.add(here.agent);
      if (here.terminal) visible.add(here.terminal);
      const current = ps.filter(p => p.tab === here.tab);
      const zoomed = current.find(p => p.zoomed);
      for (const pane of zoomed ? [zoomed] : current) visible.add(pane.terminal);
    }
    const events = this.transitions.update(all, {placed, visible, owned}, preference);
    if (!events.length) return;
    const nativeSounds = settings()?.sounds?.enabled !== false;
    const sounds = preference.sounds ?? this.defaultSounds;
    for (const {terminal, kind, needsToast} of events) {
      if (sounds && (!nativeSounds || !placed.has(terminal.address) || terminal.parent)) playSound(kind);
      if (!needsToast) continue;
      const pane = ps.find(p => p.terminal === terminal.address);
      const space = spaces().find(s => s.tabs?.some(tab => tab.id === pane?.tab));
      const tab = space?.tabs?.find(t => t.id === pane?.tab);
      const name = resolveSessionTitle(tab,terminal,pane).title;
      notify({
        title: kind === 'blocked' ? name + ' needs you' : name + ' finished',
        body: [space?.name,
          (terminal.foreground?.cwd || terminal.cwd)?.split('/').pop(), terminal.address].filter(Boolean).join("  ›  "),
        level: kind === 'blocked' ? 'error' : 'info',
        action: {name: 'agent.focus', args: {terminal: terminal.address}},
      });
    }
  }

  render() {
    return div();
  }
}
