import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  matchesKey,
  replaceControlCharacters,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui';

export interface CardTheme {
  fg(color: string, text: string): string;
}

export interface PickerOption<T> {
  label: string;
  description?: string;
  value: T;
}

export interface PickerOptions {
  signal?: AbortSignal;
}

function cleanLines(text: string): string[] {
  return String(text).replace(/\r\n?/g, '\n').split('\n').map(line => replaceControlCharacters(line));
}

function wrapClean(text: string, width: number): string[] {
  const limit = Math.max(1, width);
  const lines: string[] = [];
  for (const line of cleanLines(text)) {
    if (!line.trim()) lines.push('');
    else lines.push(...wrapTextWithAnsi(line, limit));
  }
  return lines;
}

function padVisible(text: string, width: number): string {
  const remaining = width - visibleWidth(text);
  return remaining > 0 ? text + ' '.repeat(remaining) : text;
}

/**
 * Render one explicitly pickable option as a bordered card. The selected card uses the accent border
 * and a leading marker so keyboard focus is obvious in the TUI.
 */
export function renderOptionCard(
  theme: CardTheme,
  option: { label: string; description?: string },
  width: number,
  selected: boolean,
): string[] {
  const total = Math.max(8, Math.floor(width));
  const inner = total - 4;
  const border = (text: string) => theme.fg(selected ? 'accent' : 'borderMuted', text);
  const edge = border('│');
  const lines = [border('┌' + '─'.repeat(total - 2) + '┐')];

  const labelWidth = Math.max(1, inner - 2);
  const labelText = truncateToWidth(cleanLines(option.label).join(' '), labelWidth);
  const label = selected ? theme.fg('accent', '› ' + labelText) : '  ' + labelText;
  lines.push(edge + ' ' + padVisible(label, inner) + ' ' + edge);

  if (option.description) {
    for (const wrapped of wrapClean(option.description, labelWidth)) {
      const line = '  ' + truncateToWidth(wrapped, labelWidth);
      lines.push(edge + ' ' + padVisible(theme.fg(selected ? 'muted' : 'dim', line), inner) + ' ' + edge);
    }
  }

  lines.push(border('└' + '─'.repeat(total - 2) + '┘'));
  return lines;
}

export function optionSelectLabel(option: { label: string; description?: string }): string {
  return option.description ? `${option.label}: ${option.description}` : option.label;
}

/**
 * Let the user choose one explicit option. TUI sessions get bordered, arrow-key selectable cards;
 * RPC/non-TUI sessions fall back to the host selector with the same option labels.
 */
export async function selectOption<T>(
  ctx: ExtensionContext,
  title: string,
  options: PickerOption<T>[],
  opts: PickerOptions = {},
): Promise<T | undefined> {
  const { signal } = opts;
  if (!ctx.hasUI) throw new Error('User selection requires a connected TUI or RPC UI');
  if (ctx.mode !== 'tui' || typeof ctx.ui.custom !== 'function') {
    if (signal?.aborted) return undefined;
    const labels = options.map(optionSelectLabel);
    const selected = await ctx.ui.select(title, labels, signal ? { signal } : undefined);
    const index = labels.indexOf(selected ?? '');
    return index >= 0 ? options[index].value : undefined;
  }

  return ctx.ui.custom<T | undefined>((tui, theme, keys, done) => {
    let selected = 0;
    let widthCache = 0;
    let cachedLines: string[] = [];
    let settled = false;
    const finish = (value: T | undefined) => {
      if (settled) return;
      settled = true;
      done(value);
    };
    const cancel = () => finish(undefined);
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });

    const renderLines = (width: number): string[] => {
      if (width === widthCache) return cachedLines;
      const heading = wrapClean(title, width).map(line => theme.fg('accent', line));
      const cards = options.map((option, index) => renderOptionCard(theme, option, width, index === selected));
      const hint = truncateToWidth(theme.fg('dim', '↑↓ move · Enter select · Esc cancel'), width);
      const rows = Math.max(1, tui.terminal.rows);
      const total = heading.length + 1 + cards.reduce((count, card) => count + card.length, 0) + 1;
      const lines: string[] = [];
      if (total <= rows) {
        lines.push(...heading, '');
        for (const card of cards) lines.push(...card);
        lines.push(hint);
      } else {
        // Keep the focused card and hint visible when the terminal is too short for every option.
        const card = cards[selected];
        const position = truncateToWidth(theme.fg('dim', `${selected + 1} of ${options.length}`), width);
        if (heading.length + 1 + card.length + 2 <= rows) lines.push(...heading, '', ...card, position, hint);
        else lines.push(...card, hint);
      }
      widthCache = width;
      cachedLines = lines.slice(0, rows);
      return cachedLines;
    };

    return {
      render(width: number) {
        return renderLines(width);
      },
      handleInput(data: string) {
        if (matchesKey(data, 'escape') || keys.matches(data, 'tui.select.cancel')) {
          cancel();
          return;
        }
        if (matchesKey(data, 'enter') || keys.matches(data, 'tui.select.confirm') || keys.matches(data, 'tui.input.submit')) {
          const option = options[selected];
          if (option) finish(option.value);
          return;
        }
        if (keys.matches(data, 'tui.select.up') || matchesKey(data, 'k')) {
          selected = (selected - 1 + options.length) % options.length;
        } else if (keys.matches(data, 'tui.select.down') || matchesKey(data, 'j')) {
          selected = (selected + 1) % options.length;
        } else {
          return;
        }
        widthCache = 0;
        tui.requestRender();
      },
      invalidate() {
        widthCache = 0;
      },
      dispose() {
        signal?.removeEventListener('abort', cancel);
      },
    };
  }, {
    overlay: true,
    overlayOptions: { width: '100%', maxHeight: '100%', margin: { left: 1, right: 1 } },
    blocked: { kind: 'question', message: title },
  });
}
