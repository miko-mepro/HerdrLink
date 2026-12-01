import { View, div } from 'gpui-kit';
import { v_flex, h_flex, InputState, Input, ScrollHandle } from 'gpui-base';
import { checking, closeOverlay, exec, focused, home, props, spaces, theme } from 'herdr';

const COMMAND_TIMEOUT = 8000;

async function command(program, args) {
  const result = await exec(program, args, { timeout: COMMAND_TIMEOUT });
  if (result.code !== 0) {
    throw new Error((result.stderr || result.stdout).trim() || `${program} 退出码 ${result.code}`);
  }
  return result.stdout;
}

export default class TuiTerminalPicker extends View {
  init(_props, cx) {
    this.terminals = [];
    this.selected = 0;
    this.loading = true;
    this.opening = false;
    this.error = '';
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.input = InputState.new({ placeholder: '搜索工作区、窗格、程序或目录…' });
    this.input.on('change', (_event, cx) => {
      this.selected = 0;
      this.scroll.scroll_to_item(0);
      cx.notify();
    });
    this.input.on('submit', (_event, cx) => this.attach(this.matches()[this.selected], cx));
    if (checking()) return;
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.load(cx);
  }

  load(cx) {
    cx.spawn(async (cx) => {
      try {
        const output = await command('herdr', ['api', 'snapshot']);
        const snapshot = JSON.parse(output).result.snapshot;
        const workspaces = new Map(snapshot.workspaces.map((space) => [space.workspace_id, space.label]));
        const tabs = new Map(snapshot.tabs.map((tab) => [tab.tab_id, tab.label]));
        this.terminals = snapshot.panes
          .filter((pane) => /^term_[a-zA-Z0-9_-]+$/.test(pane.terminal_id ?? ''))
          .map((pane) => ({
            terminal: pane.terminal_id,
            pane: pane.pane_id,
            title: pane.terminal_title_stripped || pane.agent || pane.pane_id,
            location: `${workspaces.get(pane.workspace_id) ?? pane.workspace_id} › ${tabs.get(pane.tab_id) ?? pane.tab_id}`,
            cwd: pane.foreground_cwd || pane.cwd || '',
          }));
        const focusedIndex = this.terminals.findIndex((terminal) => terminal.pane === snapshot.focused_pane_id);
        if (this.input.value().trim() === '' && this.terminals.length) {
          this.selected = Math.max(0, focusedIndex);
          this.scroll.scroll_to_item(this.selected);
        }
      } catch (error) {
        this.error = `无法读取 TUI 窗格：${error.message}`;
      }
      this.loading = false;
      cx.notify();
    });
  }

  matches() {
    const query = this.input.value().trim().toLowerCase();
    return this.terminals.filter((row) =>
      `${row.title} ${row.location} ${row.pane} ${row.terminal} ${row.cwd}`.toLowerCase().includes(query),
    );
  }

  attach(row, cx) {
    if (!row || this.opening) return;
    const origin = focused();
    const localSpaces = spaces().filter((space) => space.machine === null);
    const current = localSpaces.find((space) => space.id === origin?.space);
    const target = current ?? localSpaces[0];
    const argv = ['node', `${home()}/.local/share/herdr-tools/herdr-bridge/bin/tui-view.js`, row.terminal, row.pane];
    const name = `TUI · ${row.title}`;
    let action;
    let args;
    if (current && origin.pane && origin.terminal) {
      action = 'pane.split';
      args = { direction: 'right', pane: origin.pane, argv };
    } else if (target) {
      action = 'tab.new';
      args = { space: target.id, name, argv };
    } else {
      action = 'space.new';
      args = { machine: '', name: 'TUI', tab: name, argv };
    }
    this.error = '';
    this.opening = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        argv[0] = (await command('node', ['-p', 'process.execPath'])).trim();
        await command('herdr-app', ['do', action, JSON.stringify(args)]);
        this.close();
      } catch (error) {
        this.error = `无法连接 ${row.pane}：${error.message}`;
      }
      this.opening = false;
      cx.notify();
    });
  }

  close() {
    const overlay = props()?.overlay;
    if (overlay) closeOverlay(overlay);
  }

  render() {
    const t = theme();
    const rows = this.matches();
    const status = this.error || (this.loading ? '正在读取 TUI 窗格…' : this.opening ? '正在连接…' : '');
    const list = v_flex().id('terminal-list').flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll)
      .children(rows.map((row, index) => v_flex()
        .id(row.terminal)
        .px(10).py(6).gap(2).rounded(6).cursor_pointer()
        .when(index === this.selected, (el) => el.bg(t.selected))
        .hover((style) => style.bg(t.hover))
        .on_click((_event, cx) => this.attach(row, cx))
        .child(h_flex().gap(10).items_center()
          .child(div().flex_1().min_w(0).truncate().child(row.title))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(row.pane)))
        .child(div().truncate().text_size(11).text_color(t.dim).child(`${row.location} · ${row.cwd}`))))
      .when(!status && rows.length === 0, (el) => el.child(div().px(10).py(8).text_color(t.dim).child('没有匹配的 TUI 窗格')));
    return v_flex()
      .id('tui-terminal-picker').track_focus(this.handle)
      .size_full().p(16).gap(10).bg(t.popover).text_color(t.foreground).text_size(13)
      .on_key_down((event, cx) => {
        if (event.key === 'escape') return this.close();
        if (event.key !== 'up' && event.key !== 'down') return;
        if (rows.length) {
          const offset = event.key === 'down' ? 1 : -1;
          this.selected = (this.selected + offset + rows.length) % rows.length;
          this.scroll.scroll_to_item(this.selected);
        }
        cx.stop_propagation();
        cx.notify();
      })
      .child(div().text_size(15).font_semibold().child('连接 TUI 终端'))
      .child(Input.new(this.input).h(34).px(10).rounded(7).border_1().border_color(t.input).bg(t.background))
      .child(list)
      .when(Boolean(status), (el) => el.child(div().text_size(11).text_color(this.error ? t.blocked : t.dim).child(status)))
      .child(div().text_size(11).text_color(t.dim).child('↑ ↓ 选择 · Enter 连接 · Esc 关闭'));
  }
}
