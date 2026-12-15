import { div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { props, theme, closeOverlay, openOverlay, run, terminals, panes, spaces, shared, setShared } from "herdr";
import { setDirectoryTint, directoryTint, markSessionUnread } from "./ui.js";
import { DIRECTORY_TINTS } from "./session-hub/row.js";
import { offerWorktreeClose, closeSessionPane } from "./close-route.js";
import { ATTENTION_PREFS, silenced, overrideFor } from "./attention-policy.js";
export const TREE_STATE = "better-sidebar.tree";
const item=(p,id,label,action)=>div().id(id).h(31).px(10).flex().items_center().rounded(5)
  .hover(s=>s.bg(theme().hover)).on_click((_e,cx)=>{action(cx);closeOverlay(p.overlay);}).child(label);
const menu=()=>v_flex().p(5).bg(theme().popover).text_color(theme().foreground).text_size(12.5);
export class SpaceMenu {
  init() { this.p = props(); }
  render() {
    const p=this.p;
    return menu()
      .child(item(p,'manage-task','Task & worktrees…',()=>openOverlay({mod:'task-spaces-refined',kind:'popup',width:520,height:0.85,props:{action:'manage',space:p.taskSpace??p.space}})))
      .when(Boolean(p.folder && !p.virtual),e=>e.child(item(p,'space-folder','Working directory…',()=>openOverlay({
        mod:'better-sidebar-refined',kind:'popup',width:248,height:116,
        props:{view:'directory-menu',name:p.folder.split('/').pop(),folder:p.folder,machine:p.machine,hideTint:true},
      }))))
      .when(!p.virtual,e=>e.child(item(p,'copy-space-id','Copy Space ID',cx=>cx.write_to_clipboard(p.space)))
        .child(item(p,'space-rename','Rename…',()=>run('space.rename',{id:p.taskSpace??p.space})))
        .when(!p.hasChildren,m=>m.child(item(p,'space-close','Close Space…',()=>{if(!offerWorktreeClose(p.space))run('space.close',{id:p.space});}))))
      .when(p.hasChildren,e=>e.child(div().px(10).py(5).text_color(theme().dim).child('Worktree sessions are still open')))
      .when(Boolean(p.virtual),e=>e.child(div().px(10).py(5).text_color(theme().dim).child('Visual group · no terminal')));
  }
}
// Bind a menu to one live placement. Never substitute the focused pane.
function sessionTarget(p) {
  if (!p.space || !p.terminal) return null;
  const terminal = terminals().find(t => t.address === p.terminal && t.state === 'live');
  const matches = panes().filter(row => row.terminal === p.terminal);
  const pane = matches[0];
  if (!terminal || matches.length !== 1 || !pane.pane ||
      (p.generation != null && p.generation !== terminal.created_ms) ||
      (p.native && p.native !== terminal.labels?.['native.session']) ||
      !spaces().find(s => s.id === p.space)?.tabs.some(tab => tab.id === pane.tab)) return null;
  return {space:p.space, tab:pane.tab, pane:pane.pane, created:terminal.created_ms,
    native:terminal.labels?.['native.session'], launch:terminal.labels?.['agent.launch'],
    started:terminal.labels?.['cli.started']};
}

export class SessionMenu {
  init() {
    this.p = props();
    this.target = sessionTarget(this.p);
  }
  render() {
    const p=this.p;
    const terminal = terminals().find(t => t.address === p.terminal && t.state === 'live');
    const preference = shared(ATTENTION_PREFS) ?? {};
    const muted = terminal && silenced(terminal, preference);
    return menu()
      .when(Boolean(terminal), e => e.child(item(p, 'session-silence', muted ? 'Unsilence notifications' : 'Silence notifications', () => {
        const latest = shared(ATTENTION_PREFS) ?? {};
        const current = terminals().find(t => t.address === terminal.address && t.state === 'live');
        if (current && current.created_ms === terminal.created_ms)
          setShared(ATTENTION_PREFS, {...latest, overrides: overrideFor(latest, current, !muted)});
      })))
      .when(!muted && p.status==='idle',e=>e.child(item(p,'session-unread','Mark as unread',()=>markSessionUnread(p.terminal,p.active,p.native??p.generation))))
      .when(Boolean(p.manager), e => e.child(item(p, 'open-manager', `Go to manager · ${p.managerName ?? p.manager}`,
        () => run('pane.focus', { terminal: p.manager }))))
      .child(item(p,'copy-terminal-id','Copy terminal ID',cx=>cx.write_to_clipboard(p.terminal)))
      .when(Boolean(p.native),e=>e.child(item(p,'copy-native-session-id','Copy native session ID',cx=>cx.write_to_clipboard(p.native))))
      .when(Boolean(p.space),e=>e.child(item(p,'copy-space-id','Copy Space ID',cx=>cx.write_to_clipboard(p.space))))
      .when(Boolean(this.target), e=>e.child(div().px(6).py(3).child(div().h(1).bg(theme().border)))
        .child(item(p,'session-close','Close session',()=>{
          if (JSON.stringify(this.target) === JSON.stringify(sessionTarget(p))) closeSessionPane(this.target);
        })));
  }
}

export class DirectoryMenu {
  init(){this.p=props();}
  render(){
    const p=this.p,t=theme();
    return menu().child(div().px(10).py(5).text_color(t.dim).child(p.name+' · '+(p.machine==='ivm'?'IVM':p.machine||'Local')))
      .child(item(p,'directory-new-task','New task…',()=>openOverlay({mod:'task-spaces-refined',kind:'popup',width:540,height:0.85,props:{entry:'repository',action:'create',machine:p.machine??null,folder:p.newTaskFolder??p.folder}})))
      .child(item(p,'directory-close-settings','Worktree close settings…',()=>openOverlay({
        mod:'worktree-close-refined',kind:'popup',width:530,height:340,
        props:{mode:'settings',machine:p.machine??null,folder:p.folder,...(p.repo?{repo:p.repo}:{})},
      })))
      .when(!p.hideTint,el=>el.child(item(p,'directory-color-reset','No color',()=>setDirectoryTint(p.machine,p.folder,null)))
        .children(DIRECTORY_TINTS.map(([id,label,fill])=>item(p,'directory-color-'+id,label,()=>setDirectoryTint(p.machine,p.folder,id)).border_l(3).border_color(fill))));
  }
}
