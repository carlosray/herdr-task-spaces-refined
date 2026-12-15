import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { openOverlay, run } from "herdr";
import { prPlaceKey } from "../git/pr-status.js";
import { HEIGHT } from "../ui-kit.js";
import { checkoutRowLabels, workdirTree } from "./tree-model.js";
import { Icon, IconButton, SidebarScroll, TEXT, onActivateKey } from "./ui.js";

export class Workdirs {
  constructor(spaces) { this.spaces=spaces; }

  disclosure(id, title, path, icon, indent, t, suffix = null) {
    const folded=this.spaces.spaceFolded(id);
    const toggle=()=>this.spaces.toggleSpace(id);
    return h_flex().id(id).h(HEIGHT.row).flex_none().pl(indent).pr(8).gap(6).items_center().rounded(6)
      .tab_index(0).focus(s=>s.bg(t.selected)).cursor_pointer().hover(s=>s.bg(t.hover))
      .accessibility_label(`${title} · ${path} · ${folded?'Collapsed':'Expanded'}`)
      .on_click(toggle).on_key_down(onActivateKey(toggle))
      .child(Icon(folded?'chevron-right':'chevron-down',11).text_color(t.muted))
      .child(Icon(icon,13).text_color(t.muted))
      .child(div().min_w(0).flex_1().truncate().text_size(TEXT.label).tooltip(path).child(title))
      .when(Boolean(suffix),el=>el.child(suffix));
  }

  task(row, checkout, indent, t) {
    const activate=()=>row.target.pane ? run('pane.focus',{pane:row.target.pane}) : run('tab.select',{id:row.target.tab});
    return h_flex().id('workdirs-task:'+row.id).h(HEIGHT.row).flex_none().min_w(0)
      .pl(indent).pr(8).gap(6).items_center().rounded(6).cursor_pointer()
      .tab_index(0).focus(s=>s.bg(t.selected)).aria_selected(row.active)
      .accessibility_label(`${row.label} · ${checkout.folder}`)
      .when(row.active,el=>el.bg(t.selected)).when(!row.active,el=>el.hover(s=>s.bg(t.hover)))
      .on_click(activate).on_key_down(onActivateKey(activate))
      .child(this.spaces.avatar({...row.space,name:row.name},t))
      .child(div().min_w(0).flex_1().truncate().text_size(TEXT.label).tooltip(`${row.name}\n${checkout.folder}`).child(row.label))
      .child(this.spaces.statusCountsForAgents(row.agents,t));
  }

  render(t, view) {
    const hosts=workdirTree(view.spaceList,view.hosts,view.paneList,view.native,view.focus);
    const rows=[];
    for(const {machine,repos} of hosts){
      const hostID=this.spaces.hostFoldID('workdirs',machine);
      rows.push(this.spaces.machineHeader(machine,t,false,hostID));
      if(this.spaces.spaceFolded(hostID))continue;
      for(const repo of repos){
        const verified=repo.checkouts.find(checkout=>checkout.main===true)??repo.checkouts[0];
        rows.push(this.disclosure(repo.id,repo.label,repo.folder,'folder',8,t,IconButton({t,
          id:'new-task-'+repo.id,icon:'plus',iconSize:11,muted:true,label:'New task in '+repo.label,
          onClick:()=>openOverlay({mod:'task-spaces-refined',kind:'popup',width:540,height:0.85,
            props:{action:'create',entry:'repository',machine,folder:repo.folder}}),
        }).size(20)).when(Boolean(repo.repo&&verified),el=>el.on_mouse_down('right',(_e,cx)=>{
          cx.stop_propagation();
          openOverlay({mod:'better-sidebar-refined',kind:'popup',width:245,height:108,
            props:{view:'directory-menu',name:repo.label,machine,folder:verified.folder,
              repo:repo.repo,newTaskFolder:repo.folder,hideTint:true}});
        })));
        if(this.spaces.spaceFolded(repo.id))continue;
        const folders=repo.checkouts.map(checkout=>checkout.folder);
        for(const checkout of repo.checkouts){
          if(repo.repo){
            const info=this.spaces.git?.[prPlaceKey(machine,checkout.folder)];
            const branch=info?.detached?`Detached at ${info.detached}`:info?.rebasing?info.branch:
              (checkout.branch==='(detached)'?null:checkout.branch)||info?.branch;
            const {title,caption}=checkoutRowLabels(checkout,branch,[],folders);
            const kind=info?.rebasing?'Rebasing':checkout.main?'Main':'Worktree';
            rows.push(this.disclosure(checkout.id,branch?title:checkout.main?'Main':title,
              `${kind} · ${checkout.folder}`,'branch',22,t,branch||!checkout.main?
                div().flex_none().max_w(100).truncate().text_size(TEXT.caption).text_color(t.muted).child(
                  checkout.main?kind:caption?`${kind} · ${caption}`:kind):null));
            if(this.spaces.spaceFolded(checkout.id))continue;
          }
          for(const task of checkout.tasks)rows.push(this.task(task,checkout,repo.repo?36:22,t));
        }
      }
    }
    return SidebarScroll('workdirs-list',v_flex().px(10).pt(4).pb(14)
      .children(rows.length?rows:[div().px(8).py(10).text_color(t.dim).child('No working directories with open tabs.') ]));
  }
}
