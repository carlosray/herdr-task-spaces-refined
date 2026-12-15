import { exec, appHome, shared, setShared, notify } from 'herdr';
import { SESSION_ORDER, arrangeSessions, sessionDropOrder } from './session-order.js';
import { spaceContext } from './tree-model.js';
const trim=p=>(p??'').replace(/\/+$/,'')||'/';
export class SessionDrag {
  frame(view) {
    if(this.current&&Date.now()-this.current.at>15000)this.current=null;
    this.view=view;
    this.spaces=new Map((view.spaceList??[]).map(s=>[s.id,s]));
    this.saved=shared(SESSION_ORDER)??{};
    this.groups=new Map();
  }
  arrange(scope, rows) {
    const list=arrangeSessions(rows,this.saved[scope]);
    this.groups.set(scope,list);
    return list;
  }
  bind(row, scope, id, terminal, tab, space, t) {
    const mark=this.current?.reorder;
    const insert=mark?.scope===scope&&mark?.id===id;
    return row.on_mouse_down('left',(e,cx)=>this.begin(terminal,tab,space,e,cx,scope,id))
      .on_mouse_up('left',(e,cx)=>this.dropRow(scope,id,space,e,cx))
      .when(this.tracking,el=>el.on_mouse_move((e,cx)=>{
        cx.stop_propagation();this.overRow(scope,id,space,e,cx);
      }))
      .when(insert,el=>(mark.after?el.border_b(1):el.border_t(1)).border_color(t.accent));
  }
  suppressClick(){return Date.now()<(this.ignoreUntil??0);}
  get tracking(){return Boolean(this.current?.active);}
  cancel(cx){
    const tracking=this.tracking;
    this.current=null;
    if(tracking)cx?.notify();
  }
  begin(terminal,tab,space,event,cx,scope,id) {
    if(this.busy||!this.view)return;
    const panes=this.view.paneList.filter(p=>p.tab===tab&&p.terminal);
    const s=this.spaces.get(space),t=this.view.terminalByAddress.get(terminal);
    const cwd=panes[0]?.cwd||t?.foreground?.cwd||t?.cwd||s?.folder;
    if(!s||(!scope&&!cwd))return;
    cx.stop_propagation();this.error=null;this.failed=null;
    this.current={terminal,tab,space,cwd,scope,id,machine:s.machine??null,start:event.position,at:Date.now(),active:false,target:null,invalid:panes.length!==1?(panes.length?'This tab contains several terminals':'No live terminal in this tab'):null};
  }
  arm(event,cx) {
    const d=this.current;if(!d)return false;
    if(Date.now()-d.at>15000){this.cancel(cx);return false;}
    if(d.active)return this.tracking;
    const point=event.position??d.start;
    if(Math.hypot(point.x-d.start.x,point.y-d.start.y)<6)return false;
    d.active=true;
    cx.notify();
    return true;
  }
  over(space,event,cx) {
    if(!this.arm(event,cx))return;
    const d=this.current;
    const target=this.spaces.get(space);
    const targetFolder=target?spaceContext(target,null,this.view.hosts??{}).folder:null;
    const allowed=target&&target.id!==d.space&&(target.machine??null)===d.machine&&d.cwd&&trim(targetFolder)===trim(d.cwd);
    const next=allowed?space:null;
    if(d.target!==next||d.reorder){d.target=next;d.reorder=null;cx.notify();}
  }
  overRow(scope,id,space,event,cx) {
    if(!this.arm(event,cx))return false;
    const d=this.current;
    if(!scope||d.scope!==scope){this.over(space,event,cx);return true;}
    const after=event.bounds&&event.local_position ? event.local_position.y>event.bounds.height/2
      : d.reorder?.id===id&&d.reorder.after;
    const previous=d.reorder;
    const next=id===d.id?null:{scope,id,after:Boolean(after)};
    if(d.target||previous?.id!==next?.id||previous?.after!==next?.after){
      d.target=null;d.reorder=next;cx.notify();
    }
    return true;
  }
  dropRow(scope,id,space,event,cx) {
    if(!this.overRow(scope,id,space,event,cx))return false;
    cx.stop_propagation();
    const d=this.current, target=d.reorder;
    if(target){
      const order=sessionDropOrder(this.groups.get(scope)??[],d.id,id,target.after);
      if(order){
        const saved=shared(SESSION_ORDER)??{};
        setShared(SESSION_ORDER,{...saved,[scope]:order});
      }
    }
    this.finish(cx);
    return true;
  }
  leave(space,cx){if(this.current?.target===space){this.current.target=null;cx.notify();}}
  drop(space,event,cx) {
    if(!this.arm(event,cx))return false;
    cx.stop_propagation();
    // Resolve the row under mouse-up even if there hasn't been a paint since
    // the threshold move. The last highlighted row can already be out of view.
    this.over(space,event,cx);
    this.finish(cx);
    return true;
  }
  finish(cx,target=this.current?.target) {
    const d=this.current;this.current=null;
    if(!d?.active)return;
    this.ignoreUntil=Date.now()+400;
    if(target&&d.invalid)notify({title:d.invalid,body:'Moving between Spaces requires one live terminal.',level:'info'});
    else if(target)return this.submit({source:d.space,target,tab:d.tab,terminal:d.terminal},cx);
    cx.notify();
  }
  retry(cx){if(this.failed)this.submit(this.failed,cx);}
  submit(request,cx) {
    if(this.busy)return;this.busy=true;this.error=null;this.failed=request;
    cx.notify();
    cx.spawn(async cx=>{
      try {
        const args=[appHome()+'/mods/better-sidebar-refined/rehome.py',...Object.entries(request).flatMap(([k,v])=>['--'+k,v])];
        const result=await exec('python3',args,{on:null,timeout:90000});
        let body;try{body=JSON.parse(result.stdout);}catch{throw new Error('Move response unavailable. Retry verification of the same tab.');}
        if(result.code!==0||body.error)throw new Error(body.error||'Move refused');
        this.failed=null;setShared('task-spaces.open',{id:request.target,tab:request.tab});
      }catch(e){this.error=e.message;notify({title:'Session move needs attention',body:e.message,level:'warning'});}
      this.busy=false;cx.notify();
    });
  }
}
