import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, ScrollHandle } from "gpui-base";
import { appHome, exec, readTextFile, theme, props, closeOverlay, run, shared, setShared, settings, machines, layouts } from "herdr";
import { TYPE, HEIGHT, RADIUS, SPACE, controlState, STYLES, workspaceStyle } from "./ui-kit.js";
import { resolveHostMark, HOST_MARKS, HOST_MARK_CHOICES, hostLabel, hostMarkIcon } from "./host-icons.js";

const I = (name) => `mods/better-config-refined/icons/${name}.svg`;
const POLL_MS = 3000;
const UPDATE_SECTION = ":layout";
const NOTIFICATIONS_SECTION = ":notifications";
const SIDEBAR_SECTION = ':sidebar';
const ATTENTION_PREFS = 'task-spaces.attention';
const UPDATE_FILE = "task-spaces-refined-update.json";
const INSTALL_FILE = "task-spaces-refined-install.json";

export default class BetterConfig extends View {
  init(_props, cx) {
    this.section = SIDEBAR_SECTION;
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.menuFocus = cx.focus_handle();
    this.triggerFocus = new Map();
    this.ensureHostFocus = cx=>{
      for (const key of ["local",...machines().map(m=>m.name).filter(Boolean)])
        if (!this.triggerFocus.has(key)) this.triggerFocus.set(key,cx.focus_handle());
    };
    this.ensureHostFocus(cx);
    this.openMenu = null;
    this.menuIndex = 0;
    this.menuScroll = ScrollHandle.new();
    this.styleFocus = STYLES.map(() => cx.focus_handle());
    cx.spawn(async (cx) => {
      await this.loadUpdateState();
      cx.notify();
    });
    cx.timer.every(POLL_MS, cx=> {
      const count=this.triggerFocus.size;
      this.ensureHostFocus(cx);
      if(count!==this.triggerFocus.size)cx.notify();
      if (this.section===UPDATE_SECTION || this.updateState?.state==="working")
        cx.spawn(async cx=>{ if (await this.loadUpdateState()) cx.notify(); });
    });
  }

  async loadUpdateState() {
    const read = async (file) => {
      try { return JSON.parse(await readTextFile(`${appHome()}/data/${file}`) ?? "null"); }
      catch { return null; }
    };
    const old = JSON.stringify([this.installation, this.updateState, this.defaultSounds]);
    const [installation, state, attention] = await Promise.all([
      read(INSTALL_FILE), read(UPDATE_FILE), read('task-spaces-refined-attention.json'),
    ]);
    this.defaultSounds = attention?.sounds !== false;
    this.installation = installation;
    if (state?.state === "working" && Date.now() - state.at > 20 * 60 * 1000) {
      this.updateState = { state: "error", message: "The update was interrupted. Try again." };
    } else if (state && (!this.updateState?.at || state.at >= this.updateState.at)) {
      this.updateState = state;
    }
    return old !== JSON.stringify([this.installation, this.updateState, this.defaultSounds]);
  }

  startUpdate(cx) {
    if (this.updateStarting || this.updateState?.state === "working") return;
    this.updateStarting = true;
    const at = Date.now();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const script = `${appHome()}/mods/better-config-refined/update.py`;
        const result = await exec("python3", ["-B", script, "--app-home", appHome()], { timeout: 10000 });
        if (result.code) throw Error(result.stderr.trim() || "Could not start the update.");
        this.updateState = { state: "working", message: "Checking for updates…", at };
      } catch (error) {
        this.updateState = { state: "error", message: String(error.message ?? error), at };
      } finally {
        this.updateStarting = false;
        cx.notify();
      }
    });
  }

  updatePage(t) {
    const busy = this.updateStarting || this.updateState?.state === "working";
    return v_flex().gap(12)
      .child(div().text_size(TYPE.title).font_semibold().text_color(t.foreground).child("Layout updates"))
      .child(div().text_size(13).text_color(t.muted).child(this.installation
        ? `Installed version: ${this.installation.release ?? "source install"}`
        : "Install Task Spaces Refined with its release installer once to enable updates."))
      .child(div().text_size(13).text_color(t.muted)
        .child("Updates include the layout, mods and local Herdr helpers enabled at installation."))
      .child(h_flex().gap(8)
        .when(Boolean(this.installation) && !busy, (el) => el.child(this.button(t, "bc-update", "Update layout", cx => this.startUpdate(cx))))
        .child(this.button(t, "bc-releases", "View releases", cx =>
          cx.open_url("https://github.com/carlosray/herdr-task-spaces-refined/releases"))))
      .when(Boolean(this.updateState?.message), (el) => el.child(div().text_size(13)
        .text_color(this.updateState.state === "error" ? t.ansi1 : t.muted).child(this.updateState.message)));
  }

  stylePicker(t) {
    const current = workspaceStyle();
    const available = layouts();
    const expanded = !!shared("refined.zen");
    const choose = style => {
      if (expanded || current.id === style.id || !available.includes(style.id)) return;
      this.close();
      run("layout.switch", {name: style.id});
    };
    return v_flex().gap(6)
      .child(h_flex().items_center().gap(12)
        .child(div().flex_1().font_medium().child("Workspace style"))
        .child(h_flex().p(3).gap(2).bg(t.chrome).rounded(11)
          .children(STYLES.map((style,i) => {
            const selected = current.id === style.id;
            const disabled = !available.includes(style.id) || expanded;
            const row = h_flex().id("style-"+style.name).px(12).h(27).rounded(8).items_center()
              .text_size(TYPE.control).text_color(selected ? t.foreground : t.muted)
              .accessibility_label(style.name).aria_selected(selected)
              .when(selected, el=>el.bg(t.selected).font_medium())
              .child(style.name);
            if (disabled) return row.opacity(.6).tooltip(expanded ? "Restore the workspace first" : "Layout is missing");
            return row.track_focus(this.styleFocus[i]).tab_index(0).cursor_pointer()
              .focus(s=>s.border_1().border_color(t.accent))
              .when(!selected, el=>el.hover(s=>s.bg(t.hover)))
              .on_click(()=>choose(style))
              .on_key_down((e,cx)=>{
                if (!e.is_held && ["enter","space"].includes(e.key)) {cx.stop_propagation();choose(style);}
              });
          }))))
      .child(this.note(t,expanded ? "Restore the workspace with ⌥⌘Z to change styles."
        : "Each style remembers its own theme and panel sizes."));
  }

  sidebarPage(t) {
    const hostMarks = shared(HOST_MARKS) ?? {};
    const visible = shared("refined.showSessionTabs") !== false;
    const sync = shared("refined.syncSessionTabs") === true;
    const tabOption = (key, title, on) => h_flex().gap(12).items_center()
      .child(div().flex_1().child(title))
      .child(this.toggle(t, key, on, cx => { setShared(key, !on); cx.notify(); }).accessibility_label(title));
    const hosts = [...new Set([null,...machines().map(machine=>machine.name ?? null)])];
    return v_flex().gap(SPACE.card)
      .child(this.title(t,"Spaces"))
      .child(this.stylePicker(t))
      .child(div().pt(12).font_medium().child("Session tabs"))
      .child(tabOption("refined.showSessionTabs", "Show session tabs", visible))
      .when(visible, el => el.child(tabOption("refined.syncSessionTabs", "Sync order with Spaces", sync)))
      .child(this.note(t, !visible ? "Click the session title to switch tabs." + (sync ? " Order sync is paused." : "")
        : sync ? "Drag tabs or sessions to reorder them within a directory. Shells and split tabs keep their positions."
        : "Tabs and sessions in Spaces can be reordered independently."))
      .child(div().pt(12).font_medium().child("Host icons"))
      .child(this.note(t,"The same symbol identifies the host in Spaces and the directory picker. Icons follow the theme."))
      .children(hosts.map(host => {
        const key = host ?? "local";
        const label = hostLabel(host);

        const selected = resolveHostMark(hostMarks,host);
        return h_flex().gap(12).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.foreground).child(label))
          .child(this.dropdown(t, 'bc-host-mark-' + key, `Space icon for ${label}`, HOST_MARK_CHOICES, selected,
            (value, cx) => {
              const next = {...(shared(HOST_MARKS) ?? {})};
              next[key] = value;
              setShared(HOST_MARKS, next);
              cx.notify();
            }, value => this.hostIcon(t, value, host)));
      }))
      .child(div().pt(12).font_medium().child("Keyboard shortcuts"))
      .children([["Find session","⌘P"],["Recent sessions","⌘E"],
        ["Previous / next tab","⌘[  /  ⌘]"],["Previous / next Space","⇧⌘[  /  ⇧⌘]"],
        ["Expand session","⌥⌘Z"],["Right sidebar","⇧⌘B"]]
        .map(([label,key])=>h_flex().items_center()
          .child(div().flex_1().child(label)).child(this.note(t,key))));
  }

  note(t,text) {
    return div().text_size(TYPE.control).text_color(t.muted).whitespace_normal().child(text);
  }

  title(t,text) {
    return div().text_size(TYPE.title).font_semibold().text_color(t.foreground).child(text);
  }

  experimental(t) {
    const on = shared("refined.branchHints") === true;
    return v_flex().gap(12).child(this.title(t,"Experimental"))
      .child(h_flex().items_center().gap(16)
        .child(v_flex().flex_1().gap(4).child("Branch names in session lists")
          .child(this.note(t,"Append the branch, when available, in Find session, Recent and Archive.")))
        .child(this.toggle(t,"branch-hints",on,cx=>{setShared("refined.branchHints",!on);cx.notify();})
          .accessibility_label("Show branch names")));
  }

  notificationsPage(t) {
    const preference = shared(ATTENTION_PREFS) ?? {};
    const row = (key, title, detail, on) => h_flex().gap(16).py(12).items_center().border_b(1).border_color(t.border)
      .child(v_flex().flex_1().min_w(0).gap(3)
        .child(div().text_size(TYPE.body).text_color(t.foreground).child(title))
        .child(div().text_size(12.5).text_color(t.muted).child(detail)))
      .child(this.toggle(t, 'bc-notification-' + key, on, cx => {
        setShared(ATTENTION_PREFS, {...(shared(ATTENTION_PREFS) ?? {}), [key]: !on});
        cx.notify();
      }).accessibility_label(title));
    return v_flex()
      .child(div().text_size(TYPE.title).font_semibold().text_color(t.foreground).child('Notifications'))
      .child(row('managed', 'Notifications from managed agents',
        'Show unread and input indicators and notify when a managed agent needs you or finishes. Override this for a session in its context menu.',
        preference.managed === true))
      .when(settings()?.sounds?.enabled === false, el=>el.child(row('sounds', 'Notification sounds', 'Play sounds for sessions with notifications enabled.',
        preference.sounds ?? (this.defaultSounds !== false))))
      .when(settings()?.sounds?.enabled !== false, el => el.child(div().pt(12).text_size(12.5).text_color(t.muted)
        .child('Herdr plays all alert sounds. Turn off sounds in Herdr → Alerts to enable per-session sound controls.')));
  }

  close() {
    const overlay = props()?.overlay;
    if (overlay) closeOverlay(overlay);
  }

  // Pieces, as Herdr's Settings draws them -------------------------------

  button(t, id, label, onClick) {
    return div()
      .id(id)
      .flex_none()
      .px(12)
      .py(5)
      .rounded(7)
      .border_1()
      .border_color(t.border)
      .bg(t.raised)
      .cursor_pointer()
      .text_size(13)
      .text_color(t.foreground)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => onClick(cx))
      .child(label);
  }

  toggle(t, id, on, onClick) {
    return div()
      .id(id)
      .tab_index(0).focus(s=>s.border_1().border_color(t.accent)).on_key_down((e,cx)=>{
        if(!e.is_held && ["space","enter"].includes(e.key)){cx.stop_propagation();onClick(cx);}
      }).w(36)
      .h(20)
      .rounded(10)
      .p(2)
      .cursor_pointer()
      .bg(on ? t.accent : t.hover)
      .flex()
      .when(on, (el) => el.justify_end())
      .on_click((_e, cx) => onClick(cx))
      .child(div().w(16).h(16).rounded(8).bg(on ? t.accent_foreground : t.muted));
  }

  hostIcon(t, value, host) {
    const path = hostMarkIcon(value, host);
    const slot = h_flex().size(16).flex_none().items_center().justify_center().text_color(t.muted);
    if (path) return slot.child(svg(path).size(16).flex_none());
    return slot;
  }

  // Keep the list in its own viewport. A popup over the scrollable settings body
  // used to send wheel gestures to the page underneath.
  dropdown(t, id, label, choices, now, onPick, optionIcon) {
    const key = id.slice("bc-host-mark-".length);
    const focus = this.triggerFocus.get(key);
    const show = cx => {
      const entries = Object.entries(choices);
      this.menuIndex = Math.max(0, entries.findIndex(([value]) => value === now));
      this.openMenu = {id, label, entries, now, onPick, optionIcon, focus};
      this.menuScroll.scroll_to_item(this.menuIndex);
      this.menuFocus.focus();
      cx.notify();
    };
    return h_flex().id(id+"-trigger").h(28).w(176).px(10).gap(6).items_center()
      .when(Boolean(focus), el=>el.track_focus(focus).tab_index(0))
      .accessibility_label(label).rounded(7).border_1().border_color(t.border)
      .bg(t.raised).text_size(13).text_color(t.foreground).cursor_pointer()
      .hover(s=>s.bg(t.hover)).focus(s=>s.border_color(t.accent))
      .on_click((_e,cx)=>show(cx))
      .on_key_down((e,cx)=>{
        if (!e.is_held && ["enter","space","down"].includes(e.key)) {cx.stop_propagation();show(cx);}
      })
      .child(optionIcon(now))
      .child(div().flex_1().truncate().child(choices[now] ?? now))
      .child(div().text_color(t.muted).child("›"));
  }

  closeIconList(cx) {
    const focus = this.openMenu?.focus;
    this.openMenu = null;
    (focus ?? this.handle).focus();
    cx.notify();
  }

  iconList(t) {
    const {id,label,entries,now,onPick,optionIcon} = this.openMenu;
    const pick = (value,cx) => {
      this.closeIconList(cx);
      if (value !== now) onPick(value,cx);
    };
    return v_flex().id("host-icons-page").flex_1().min_w(0).h_full().p(18).gap(12)
      .track_focus(this.menuFocus)
      .on_key_down((e,cx)=>{
        const k=e.key;
        if (k==="escape") {cx.stop_propagation();this.closeIconList(cx);return;}
        if (k==="enter" || k==="space") {
          cx.stop_propagation();
          if (!e.is_held) pick(entries[this.menuIndex][0],cx);
          return;
        }
        const last=entries.length-1;
        if (k==="home") this.menuIndex=0;
        else if (k==="end") this.menuIndex=last;
        else if (["up","down","pageup","pagedown"].includes(k)) {
          const delta=({up:-1,down:1,pageup:-10,pagedown:10})[k];
          this.menuIndex=Math.max(0,Math.min(last,this.menuIndex+delta));
        } else return;
        cx.stop_propagation();
        this.menuScroll.scroll_to_item(this.menuIndex);
        cx.notify();
      })
      .child(h_flex().items_center().gap(12).flex_none()
        .child(this.button(t,"icons-back","‹  Back",cx=>this.closeIconList(cx)))
        .child(this.title(t,label)))
      .child(v_flex().relative().flex_1().min_h(0)
        .child(v_flex().id(id+"-list").flex_1().min_h(0).pr(14)
          .overflow_y_scroll().track_scroll(this.menuScroll)
          .children(entries.map(([value,name],i)=>
            h_flex().id(id+"-"+value).h(34).flex_none().px(10).gap(10).items_center()
              .rounded(7).cursor_pointer().role("list_box_option").aria_selected(value===now)
              .when(i===this.menuIndex,el=>el.aria_active_descendant().bg(t.selected))
              .hover(s=>s.bg(t.hover)).on_click((_e,cx)=>pick(value,cx))
              .child(optionIcon(value)).child(div().flex_1().child(name))
              .when(value===now,el=>el.child(svg(I("check")).size(14).text_color(t.accent))))))
        .child(Scrollbar.vertical(id+"-list").mode("always").absolute().inset_0()));
  }

  nav(t) {
    const item = (id,label,action) => {
      const selected=this.section===id;
      const click = cx=>{
        if(action){this.close();action();return;}
        this.section=id;this.openMenu=null;this.handle.focus();cx.notify();
      };
      return controlState(h_flex().id("settings-"+id).h(HEIGHT.header).px(10).items_center()
        .rounded(RADIUS.control).cursor_pointer().text_color(selected?t.foreground:t.muted)
        .aria_selected(selected).accessibility_label(label).tab_index(0).focus(s=>s.bg(t.selected))
        .on_click((_e,cx)=>click(cx)).on_key_down((e,cx)=>{
          if (!e.is_held && ["enter","space"].includes(e.key)) {cx.stop_propagation();click(cx);}
        }).child(div().flex_1().child(label))
        .when(Boolean(action),el=>el.child(div().text_color(t.dim).child("›"))),t,{selected});
    };
    const heading=label=>div().px(10).pt(16).pb(5).text_size(TYPE.meta).font_semibold().text_color(t.muted).child(label);
    return v_flex().w(202).h_full().flex_none().p(12).gap(2).bg(t.chrome).when(!workspaceStyle().classic,el=>el.rounded(workspaceStyle().glass?16:11))
      .child(div().px(10).pt(6).child(this.title(t,"Settings")))
      .child(heading("Herdr"))
      .children([["look","Appearance"],["machines","Machines"],["alerts","Alerts"],["keyboard","Keyboard"],
        ["updates","App updates"],["privacy","Privacy"]].map(([section,label])=>item(section,label,()=>run("app.settings",{section}))))
      .child(heading("Layout"))
      .child(item(SIDEBAR_SECTION,"Spaces"))
      .child(item("agents","Agents",()=>run("mod.open",{name:"agent-settings-refined"})))
      .child(item(NOTIFICATIONS_SECTION,"Notifications"))
      .child(item("experimental","Experimental"))
      .child(item(UPDATE_SECTION,"Layout updates"));
  }

  render(cx) {
    const t = theme();

    return h_flex()
      .id("settings-root").text_size(TYPE.body).text_color(t.foreground)
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .items_start()
      .bg(t.popover)
      .on_key_down((e, cx) => {
        if (e.key !== "escape" || this.openMenu) return;
        cx.stop_propagation();
        this.close();
      })
      .when(!workspaceStyle().classic, el=>el.p(10))
      .child(this.nav(t))
      .child(this.openMenu ? this.iconList(t) :
        div()
          .relative()
          .flex_1()
          .min_w(0)
          .h_full()
          .child(
            div()
              .id("bc-body").when(workspaceStyle().islands,el=>el.ml(8).rounded(11).bg(t.background))
              .size_full()
              .overflow_y_scroll()
              .child(
                div()
                  .px(28)
                  .py(22)
                  .child(this.section === UPDATE_SECTION ? this.updatePage(t)
                    : this.section === NOTIFICATIONS_SECTION ? this.notificationsPage(t)
                    : this.section === SIDEBAR_SECTION ? this.sidebarPage(t)
                    : this.experimental(t)),
              ),
          )
          .child(Scrollbar.vertical("bc-body").mode("scrolling").absolute().inset_0()),
      );
  }
}
