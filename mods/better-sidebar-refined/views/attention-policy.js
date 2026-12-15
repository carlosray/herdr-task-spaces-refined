export const ATTENTION_PREFS = 'task-spaces.attention';
export const MUTED_SESSIONS = 'task-spaces.muted-sessions';

export function managed(terminal) {
  const labels = terminal?.labels;
  return Boolean(terminal?.parent || labels?.['orchestration.parent-session'] ||
    labels?.['orchestration.parent'] || labels?.['orchestration.parent-terminal']);
}

function generation(terminal) {
  return terminal?.created_ms ?? terminal?.labels?.['agent.launch'] ?? null;
}

export function silenceOverride(preference, terminal) {
  const override = preference.overrides?.[terminal?.address];
  return override && override.generation === generation(terminal) ? override.silenced : undefined;
}

export function silenced(terminal, preference) {
  return silenceOverride(preference, terminal) ?? (managed(terminal) && preference.managed !== true);
}

export function overrideFor(preference, terminal, value) {
  return {...preference.overrides, [terminal.address]: {generation: generation(terminal), silenced: value}};
}

export function displayStatus(status, terminal, preference) {
  return ['done', 'blocked', 'error'].includes(status) && silenced(terminal, preference) ? 'idle' : status;
}

export function toastAddress(note) {
  if (note?.action?.name !== 'agent.focus' || typeof note.title !== 'string') return null;
  if (note.level === 'info' && note.title.endsWith(' finished') ||
      note.level === 'error' && note.title.endsWith(' needs you'))
    return note.action.args?.terminal ?? null;
  return null;
}

const blocked = status => status === 'blocked' || status === 'error';
const busy = status => status === 'working' || blocked(status);

export class AttentionTransitions {
  previous = null;

  update(terminals, {placed, visible, owned}, preference) {
    const current = new Map(), events = [];
    for (const terminal of terminals) {
      const {address, status} = terminal;
      if (terminal.state !== 'live' || !owned.has(address)) continue;
      const identity = generation(terminal);
      current.set(address, {identity, status});
      const previous = this.previous?.get(address);
      if (!previous || previous.identity !== identity || silenced(terminal, preference)) continue;
      const looking = visible.has(address);
      const kind = blocked(status) && !blocked(previous.status) ? 'blocked' :
        busy(previous.status) && status && !busy(status) && !looking ? 'done' : null;
      if (kind) events.push({terminal, kind, needsToast: !looking && (!placed.has(address) || Boolean(terminal.parent))});
    }
    this.previous = current;
    return events;
  }
}
