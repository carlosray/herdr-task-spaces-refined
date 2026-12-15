"""Full-screen terminal view. Rows carry resolver actions, never launch commands."""
from contextlib import contextmanager, suppress
import curses
from dataclasses import dataclass
import os
import sys
import socket
import unicodedata


@contextmanager
def fullscreen():
    # The agent wrapper captures stdout as JSON. Only the screen may write to
    # the tty. Always restore both the pipe and terminal modes before dispatch.
    if not os.isatty(0) or os.getenv('TERM','dumb') in ('','dumb'):
        yield None
        return
    try:
        curses.setupterm(fd=0)
        tty = os.open('/dev/tty', os.O_WRONLY) if curses.tigetstr('smcup') else None
    except (OSError, curses.error):
        tty = None
    if tty is None:
        yield None
        return
    sys.stdout.flush()
    saved = os.dup(1)
    screen = None
    try:
        os.dup2(tty, 1)
        screen = curses.initscr()
        curses.noecho()
        curses.cbreak()
        screen.keypad(True)
        with suppress(curses.error):
            curses.curs_set(0)
        if hasattr(curses, 'set_escdelay'):
            curses.set_escdelay(40)
        curses.mouseinterval(0)
        curses.mousemask(curses.BUTTON1_PRESSED | curses.BUTTON4_PRESSED | getattr(curses,'BUTTON5_PRESSED',0))
        yield Browser(screen)
    finally:
        if screen is not None:
            for reset in (lambda: curses.mousemask(0), lambda: screen.keypad(False),
                          curses.nocbreak, curses.echo, curses.endwin):
                with suppress(curses.error):
                    reset()
        os.dup2(saved, 1)
        os.close(saved)
        os.close(tty)


def width(char):
    if unicodedata.combining(char):
        return 0
    return 2 if unicodedata.east_asian_width(char) in ('W','F') else 1


def fit(value, limit, tail=False):
    """Clip by terminal cells. Never interpret control sequences from a title."""
    text = ''.join(c if c.isprintable() else '?' for c in value)
    if limit <= 0:
        return ''
    if sum(map(width,text)) <= limit:
        return text
    out = []
    remaining = limit - 1
    for char in reversed(text) if tail else text:
        remaining -= width(char)
        if remaining < 0:
            break
        out.append(char)
    return '…'+''.join(reversed(out)) if tail else ''.join(out)+'…'


@dataclass
class Entry:
    action: tuple
    title: str
    group: str = ''
    detail: str = ''
    badge: str = ''
    search: str = ''


def filtered(rows, query):
    words = query.casefold().split()
    if not words:
        return rows
    def score(row):
        if row.action[0] not in ('task','attach','dir','owner','allocate'):
            return None
        title = row.title.casefold()
        text = ' '.join((title,row.detail,row.search,row.badge,row.group)).casefold()
        rank = 0
        for word in words:
            if word in title:
                rank += int(not title.startswith(word))
            elif word in text:
                rank += 2
            else:
                chars = iter(text)
                if not all(c in chars for c in word):
                    return None
                rank += 3
        return rank
    ranked = [(value,idx,row) for idx,row in enumerate(rows) if (value:=score(row)) is not None]
    return [row for _,_,row in sorted(ranked)]


def grouped(rows):
    groups = {}
    for row in rows:
        groups.setdefault(row.group,[]).append(row)
    return [item for group in groups.values() for item in group]


class Browser:
    def __init__(self, screen):
        self.screen = screen
        self.host = socket.gethostname().split(".")[0]
        self.previous = None
        self.notice = None
        self.positions = {}
        self.context = None
        self.home = []
        self.previews = {}
        self.accent = self.good = curses.A_BOLD
        self.dim = curses.A_DIM
        self.selected = curses.A_REVERSE | curses.A_BOLD
        self.secondary = curses.A_REVERSE
        if not os.getenv('NO_COLOR'):
            with suppress(curses.error):
                curses.start_color()
                curses.use_default_colors()
                if curses.COLORS >= 8:
                    for idx,fg,bg in [(1,curses.COLOR_CYAN,-1),(2,curses.COLOR_GREEN,-1),
                                      (3,curses.COLOR_WHITE,24 if curses.COLORS>=256 else curses.COLOR_BLUE),
                                      (4,curses.COLOR_CYAN,24 if curses.COLORS>=256 else curses.COLOR_BLUE)]:
                        curses.init_pair(idx,fg,bg)
                    self.accent = curses.color_pair(1) | curses.A_BOLD
                    self.good = curses.color_pair(2)
                    self.selected = curses.color_pair(3) | curses.A_BOLD
                    self.secondary = curses.color_pair(4)

    def configure(self, tool, cwd, tasks, related, labels, paths, home, previews, live):
        self.tool, self.cwd = tool, cwd
        self.tasks, self.related = tasks, related
        self.labels, self.paths = labels, paths
        self.home = self.entries(home,'home')
        self.previews = {key:self.entries(rows,'space') for key,rows in previews.items()}
        self.recent = grouped(sorted((r for r in self.home if r.action[0]=='attach'),
                                     key=lambda r:-r.action[1]['created']))
        self.total = sum(r.action[0]=='task' for r in self.home)
        self.live = live

    def entries(self, rows, page):
        result = []
        for action,text in rows:
            kind,value = action
            primary,_,rest = text.partition('  ·  ')
            if kind=='task':
                task = self.tasks[value]
                group = 'In this directory' if value in self.related else 'Other Spaces' if self.related else 'All Spaces'
                count,_,path = rest.partition('  ·  ')
                result.append(Entry(action,self.labels[value],group,path,count.split()[0],task['folder']))
            elif kind=='attach':
                folder = self.paths.get((value['task'],value['cwd']),value['cwd'])
                owner = self.labels.get(value['task'],'Terminal')
                group = owner if page=='home' else folder
                detail = '  ›  '.join((owner,folder,value['address']))
                badge = '  '.join(filter(None,[value['tool'],value['status']]))
                result.append(Entry(action,value['title'],group,detail,badge,text+' '+value['cwd']))
            elif kind=='dir':
                result.append(Entry(action,rest,'',value,primary,value))
            elif kind!='back':
                result.append(Entry(action,primary.replace('＋','+'),'',rest))
        return grouped(result)

    def put(self, y, x, text, cols, attr=0, tail=False):
        if cols<=0:
            return
        with suppress(curses.error):
            self.screen.addstr(y,x,fit(text,cols,tail),attr)

    def bar(self,y,x,w,attr):
        with suppress(curses.error):
            self.screen.hline(y,x,' ',w,attr)

    def pane(self,x,w,title,rows,index,active,top,bottom,side=False):
        if w<4 or bottom<=top:
            return
        counter = f'{index+1}/{len(rows)}' if rows and active else ''
        self.put(top,x+1,title,w-3-len(counter),curses.A_BOLD if active else self.dim)
        self.put(top,x+w-len(counter)-1,counter,len(counter),self.dim)
        if not rows:
            self.put(min(top+2,bottom-1),x+1,'No matches' if active or title=='Search' else 'No live sessions',w-2,self.dim)
            return
        room = bottom-top-1
        headings = sum(bool(r.group) and (not i or rows[i-1].group!=r.group) for i,r in enumerate(rows))
        spacious = len(rows)+2*headings <= room
        lines = []
        pos = 0
        previous = None
        for n,row in enumerate(rows):
            if row.group and row.group!=previous:
                if spacious and lines:
                    lines.append((None,''))
                lines.append((None,row.group))
            previous = row.group
            if n==index:
                pos = len(lines)
            lines.append((n,row))
        start = min(max(0,len(lines)-room),max(0,pos-room+(2 if room>2 else 1)))
        if start>0 and room>=3 and lines[start][0] is not None and lines[start][1].group:
            lines[start] = (None,lines[start][1].group)
        for y,(n,row) in enumerate(lines[start:start+room],top+1):
            if n is None:
                if y==bottom-1:
                    break
                self.put(y,x+1,row,w-2,self.accent,tail=row.startswith(('~','/')))
                continue
            if active:
                self.hits[y]=n
            marked = n==index
            hot = marked and active
            if hot:
                self.bar(y,x,w,self.selected)
            style = self.selected if hot else self.accent if marked else 0
            mark = '›' if hot else ' '
            self.put(y,x,mark,1,style)
            badge = row.badge
            if row.action[0]=='attach' and w<47:
                badge = row.action[1]['tool']
            if w<24:
                badge = ''
            badge = fit(badge,max(0,w//2))
            length = sum(map(width,badge))
            self.put(y,x+2,row.title,w-4-length,style,tail=row.action[0]=='dir')
            if badge:
                live = row.action[0]=='attach' and row.action[1]['status'] in ('working','running','busy')
                self.put(y,x+w-1-length,badge,length,self.secondary if hot else self.good if live else self.dim)
            elif row.action[0]=='quick' and not side:
                left = 5+sum(map(width,row.title))
                self.put(y,x+left,row.detail,w-left-1,self.secondary if hot else self.dim,tail=True)

    def draw(self,page,prompt,rows,index,query,keys,editing):
        screen = self.screen
        screen.erase()
        h,w = screen.getmaxyx()
        self.hits = {}
        self.split = 0
        if h<9 or w<32:
            self.put(0,0,'Resize terminal · Esc back',w-1,self.accent)
            screen.refresh()
            return False
        prompt_before = prompt
        if editing and self.previous:
            page,prompt_before,rows,index = self.previous
        else:
            self.previous = (page,prompt,rows,index)
        current = rows[index] if rows else None
        kind,value = current.action if current else ('',None)
        home = page=='home'
        wide = w>=84 and h>=13
        brand = 'Herdr  /  '+self.tool
        self.put(0,2,brand,w-4,self.accent)
        summary = f'{self.total} spaces   {self.live} live   {self.host[:22]}' if wide else ''
        self.put(0,len(brand)+5,self.cwd,w-len(brand)-10-len(summary),self.dim,True)
        self.put(0,w-len(summary)-2,summary,len(summary),self.dim)
        prefix = prompt if editing else 'Search'
        self.put(2,2,prefix+'  ›',w-4,curses.A_BOLD)
        field = query+'▏' if query else 'Type to filter…'
        if editing:
            before,after = query[:self.cursor],query[self.cursor:]
            remain = w-len(prefix)-8
            field = fit(before,max(1,remain-1),True)+'▏'+after
        self.put(2,len(prefix)+6,field,w-len(prefix)-8,0 if query or editing else self.dim,not editing)
        if editing:
            prompt = prompt_before
        top = 4 if h>=13 else 3
        bottom = h-3
        left = [r for r in self.home if r.action[0]!='attach']
        if wide:
            self.split = min(43,max(29,w//3))
            for y in range(top,bottom):
                self.put(y,self.split,'│',1,self.dim)
            if home:
                self.pane(1,self.split-2,'Spaces',rows,index,True,top,bottom,True)
                preview = self.previews.get(value,[]) if kind=='task' else []
                title = self.labels[value] if kind=='task' else 'Recent sessions'
                if not current:
                    title = 'Search'
                elif kind=='attach':
                    preview = [current]
                    title = 'Session'
                elif kind!='task':
                    preview = self.recent
                self.pane(self.split+2,w-self.split-3,title,preview,-1,False,top,bottom)
            else:
                active = next((i for i,r in enumerate(left) if r.action==('task',self.context)),-1)
                self.pane(1,self.split-2,'Spaces',left,active,False,top,bottom,True)
                self.pane(self.split+2,w-self.split-3,prompt,rows,index,True,top,bottom)
        else:
            self.pane(1,w-2,prompt,rows,index,True,top,bottom)
        detail = current.detail if current else ('Ctrl-N  Create from search' if 'ctrl-n' in keys else 'No results')
        self.put(h-3,2,self.notice or (self.edit_target if editing else detail),w-4,
                 self.accent if self.notice else self.dim,True)
        enter = ('Confirm' if editing else 'Attach' if kind=='attach' else 'Start' if kind=='quick'
                 else 'Open' if current else 'Name' if 'ctrl-n' in keys else 'Back')
        hints = ['Enter '+enter,'Esc '+('cancel' if home and not query and not editing else 'back')]
        if not editing:
            if 'ctrl-n' in keys:hints.append('^N '+('Space' if home else 'Name'))
            if 'ctrl-d' in keys:hints.append('^D Folders')
            if self.recent and home:hints.append('Tab '+('Open' if kind=='task' else 'Sessions'))
            if 'alt-u' in keys:hints.append('Alt-U Quick')
            hints.append('^C Quit')
        self.put(h-1,2,'   '.join(hints),w-4,self.accent)
        screen.refresh()
        return True

    def read(self):
        key = self.screen.get_wch()
        if key=='\x1b':
            # Accept both normal and application cursor sequences, including
            # terminals that do not follow the keypad mode in terminfo.
            self.screen.timeout(25)
            try:
                second = self.screen.get_wch()
                if second in ('u','U'):
                    return 'alt-u'
                if second in ('[','O'):
                    return {'A':curses.KEY_UP,'B':curses.KEY_DOWN,'C':curses.KEY_RIGHT,
                            'D':curses.KEY_LEFT}.get(self.screen.get_wch(),0)
                (curses.ungetch if isinstance(second,int) else curses.unget_wch)(second)
                return key
            except curses.error:
                return key
            finally:
                self.screen.timeout(-1)
        return key

    def menu(self,prompt,rows,hint,*,shortcuts=(),edit=None,page='space',context=None):
        self.context = context
        editing = edit is not None
        if editing:
            self.edit_target = rows[0][1]
            entries = []
        elif page=='home':
            entries = self.home
        elif page=='recent':
            entries = self.recent
        else:
            entries = self.entries(rows,page)
        query = edit or ''
        self.cursor = len(query)
        identity = (page,context,prompt)
        index = self.positions.get(identity,0)
        while True:
            items = filtered(entries,query)
            if page=='home' and not query.strip():
                items = [r for r in items if r.action[0]!='attach']
            index = max(0,min(index,len(items)-1))
            if not query:
                self.positions[identity] = index
            visible = self.draw(page,prompt,items,index,query,shortcuts,editing)
            key = self.read()
            if key!=curses.KEY_RESIZE:
                self.notice = None
            if key=='\x03':
                raise KeyboardInterrupt
            if editing and visible and key not in ('\x1b',curses.KEY_BTAB):
                if key in ('\r','\n',curses.KEY_ENTER):
                    return ('value',query.strip())
                if key in (curses.KEY_HOME,'\x01'):
                    self.cursor = 0
                elif key in (curses.KEY_END,'\x05'):
                    self.cursor = len(query)
                elif key==curses.KEY_LEFT:
                    self.cursor = max(0,self.cursor-1)
                elif key==curses.KEY_RIGHT:
                    self.cursor = min(len(query),self.cursor+1)
                elif key==curses.KEY_DC:
                    query = query[:self.cursor]+query[self.cursor+1:]
                elif key in ('\x7f','\b',curses.KEY_BACKSPACE,'\x15','\x17'):
                    start = max(0,self.cursor-1)
                    if key=='\x15':
                        start = 0
                    elif key=='\x17':
                        start = len(query[:self.cursor].rstrip().rpartition(' ')[0])
                    query = query[:start]+query[self.cursor:]
                    self.cursor = start
                elif isinstance(key,str) and key.isprintable():
                    query = query[:self.cursor]+key+query[self.cursor:]
                    self.cursor += 1
                continue
            if key in ('\x1b',curses.KEY_LEFT,curses.KEY_BTAB):
                if query and not editing:
                    query = ''
                    index = self.positions.get(identity,0)
                    continue
                return ('back',None)
            if not visible:
                continue
            if key in ('\r','\n',curses.KEY_ENTER):
                if items:
                    return items[index].action
                if 'ctrl-n' in shortcuts and query.strip():
                    return ('ctrl-n',query.strip())
            elif key in ('\x7f','\b',curses.KEY_BACKSPACE,'\x15','\x17'):
                query = '' if key=='\x15' else query.rstrip().rpartition(' ')[0] if key=='\x17' else query[:-1]
                index = 0
            elif key in ('\x0e','\x04','alt-u'):
                shortcut = {'\x0e':'ctrl-n','\x04':'ctrl-d'}.get(key,key)
                if shortcut in shortcuts:
                    return (shortcut,query.strip())
            elif isinstance(key,str) and key.isprintable():
                query += key
                index = 0
            elif key==curses.KEY_MOUSE:
                with suppress(curses.error):
                    _,x,y,_,buttons = curses.getmouse()
                    if buttons & curses.BUTTON4_PRESSED:
                        index -= 3
                    elif buttons & getattr(curses,'BUTTON5_PRESSED',0):
                        index += 3
                    elif y in self.hits and (not self.split or (x<self.split)==(page=='home')):
                        index = self.hits[y]
            elif key==curses.KEY_DOWN:
                index += 1
            elif key in (curses.KEY_UP,'\x10'):
                index -= 1
            elif key in (curses.KEY_NPAGE,curses.KEY_PPAGE):
                index += max(1,self.screen.getmaxyx()[0]-10)*(1 if key==curses.KEY_NPAGE else -1)
            elif key==curses.KEY_HOME:
                index = 0
            elif key==curses.KEY_END:
                index = len(items)-1
            elif key in ('\t',curses.KEY_RIGHT):
                if page=='home' and key=='\t' and self.recent and (not items or items[index].action[0]!='task'):
                    result = self.menu('Recent sessions',[],'',page='recent')
                    if result[0]!='back':
                        return result
                    continue
                if key=='\t' and page!='home':
                    return ('back',None)
                if items and items[index].action[0] in ('task','dir','dirs'):
                    return items[index].action
