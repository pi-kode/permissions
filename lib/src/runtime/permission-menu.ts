import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { matchesKey, truncateToWidth } from '@earendil-works/pi-tui';

export interface MenuItem<T> {
  label: string;
  detail?: string;
  searchText?: string;
  value: T;
}

export function filterMenuItems<T>(items: MenuItem<T>[], query: string): MenuItem<T>[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return items;
  return items.filter(item => {
    const haystack = `${item.label} ${item.detail ?? ''} ${item.searchText ?? ''}`.toLowerCase();
    return terms.every(term => haystack.includes(term));
  });
}

export function selectSearchableMenu<T>(
  ctx: ExtensionContext,
  title: string,
  items: MenuItem<T>[],
): Promise<T | undefined> {
  if (ctx.mode !== 'tui' || typeof ctx.ui.custom !== 'function') return Promise.resolve(undefined);
  return ctx.ui.custom<T | undefined>((tui, theme, keys, done) => {
    let query = '';
    let selected = 0;
    let offset = 0;
    let cacheWidth = 0;
    let cacheRows = 0;
    let cacheVersion = -1;
    let version = 0;
    let lines: string[] = [];

    const invalidate = () => { cacheWidth = 0; cacheVersion = -1; };
    const touch = () => { version++; invalidate(); };
    const filtered = () => filterMenuItems(items, query);
    // Leave room for the conversation and footer when replacing the composer.
    const pageSize = () => Math.max(1, Math.min(8, tui.terminal.rows - 4));
    const resetSelection = () => { selected = 0; offset = 0; };

    return {
      render(width) {
        const { rows: terminalRows } = tui.terminal;
        if (cacheWidth === width && cacheRows === terminalRows && cacheVersion === version) return lines;
        const list = filtered();
        selected = list.length ? Math.max(0, Math.min(selected, list.length - 1)) : 0;
        const visibleRows = pageSize();
        offset = Math.max(0, Math.min(offset, Math.max(0, list.length - visibleRows)));
        if (selected < offset) offset = selected;
        if (selected >= offset + visibleRows) offset = selected - visibleRows + 1;
        const visible = list.slice(offset, offset + visibleRows);
        const heading = truncateToWidth(theme.fg('accent', title), width);
        const search = truncateToWidth(theme.fg('dim', `Search: ${query}${query ? '' : ' (type to filter modes and rules)'}`), width);
        const rows = visible.length
          ? visible.map((item, index) => {
              const text = `${offset + index === selected ? '›' : ' '} ${item.label}${item.detail ? ` — ${item.detail}` : ''}`;
              return offset + index === selected ? truncateToWidth(theme.fg('accent', text), width) : truncateToWidth(text, width);
            })
          : [truncateToWidth(theme.fg('dim', 'No matching permissions'), width)];
        const range = list.length ? ` ${offset + 1}–${Math.min(offset + visibleRows, list.length)} of ${list.length}` : '';
        const hint = truncateToWidth(theme.fg('dim', `↑↓ move · PgUp/PgDn · Enter select · Esc cancel${range}`), width);
        lines = [heading, search, ...rows, hint].slice(0, Math.max(1, terminalRows));
        cacheWidth = width;
        cacheRows = terminalRows;
        cacheVersion = version;
        return lines;
      },
      handleInput(data: string) {
        const list = filtered();
        const visibleRows = pageSize();
        if (matchesKey(data, 'escape') || keys.matches(data, 'tui.select.cancel')) {
          done(undefined);
          return;
        }
        if (matchesKey(data, 'enter') || keys.matches(data, 'tui.select.confirm') || keys.matches(data, 'tui.input.submit')) {
          const item = list[selected];
          if (item) done(item.value);
          return;
        }
        if (keys.matches(data, 'tui.select.up')) {
          if (list.length) selected = (selected - 1 + list.length) % list.length;
        } else if (keys.matches(data, 'tui.select.down')) {
          if (list.length) selected = (selected + 1) % list.length;
        } else if (keys.matches(data, 'tui.select.pageUp')) {
          selected = Math.max(0, selected - visibleRows);
        } else if (keys.matches(data, 'tui.select.pageDown')) {
          selected = list.length ? Math.min(list.length - 1, selected + visibleRows) : 0;
        } else if (matchesKey(data, 'backspace') || data === '\x7f' || data === '\b' || keys.matches(data, 'tui.editor.deleteCharBackward')) {
          if (query) {
            query = Array.from(query).slice(0, -1).join('');
            resetSelection();
          }
        } else if (matchesKey(data, 'ctrl+u')) {
          if (query) {
            query = '';
            resetSelection();
          }
        } else if (data.length > 0 && !data.startsWith('\x1b') && !/[\x00-\x1f\x7f]/.test(data)) {
          query += data;
          resetSelection();
        }
        touch();
        tui.requestRender();
      },
      invalidate,
    };
  }, {
    overlay: false,
    blocked: { kind: 'question', message: title },
  });
}
