import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';

export interface AgentRunView {
  runId: string;
  id: string;
  role: string;
  prompt: string;
  status: string;
  startedAt: number;
  finishedAt?: number;
  activity: string;
  output: string;
  error?: string;
}

export interface AgentDashboardSource {
  runs(): readonly AgentRunView[];
  subscribe(listener: () => void): () => void;
  cancel(runId: string): void;
  suspended(): boolean;
}

export const isAgentActive = (run: AgentRunView): boolean => run.finishedAt === undefined;

// Model text, prompts, tool arguments and results must not control the terminal.
export function agentTerminalText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\t/g, '  ').replace(
    /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

export async function showAgentDashboard(ctx: ExtensionContext, source: AgentDashboardSource): Promise<void> {
  if (ctx.mode !== 'tui' || typeof ctx.ui.custom !== 'function') {
    if (ctx.hasUI) ctx.ui.notify(agentTerminalText(source.runs().map(run => `${run.role}: ${run.status} — ${run.activity}`).join('\n') || 'No subagent runs yet.'), 'info');
    return;
  }
  if (source.suspended()) {
    ctx.ui.notify('Subagent approval pending. Respond to the permission prompt before opening /agents.', 'info');
    return;
  }
  let release = () => {};
  const disposed = new Promise<void>(resolve => { release = resolve; });
  const interaction = ctx.ui.custom<void>((tui, theme, keys, done) => {
    let selectedId = source.runs().at(-1)?.runId;
    let offset = 0;
    let follow = true;
    let pageSize = 1;
    let closed = false;
    let unsubscribe = () => {};
    const close = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      done();
    };
    unsubscribe = source.subscribe(() => {
      if (source.suspended()) close();
      else tui.requestRender();
    });
    const selected = () => source.runs().find(run => run.runId === selectedId) ?? source.runs()[0];
    return {
      render(width) {
        const rows = Math.max(1, tui.terminal.rows - 2);
        const fit = (text: string) => truncateToWidth(agentTerminalText(text).replace(/\n/g, ' '), width);
        const runs = source.runs();
        const run = selected();
        selectedId = run?.runId;
        if (rows < 7 || width < 24) return [fit('Agents · resize terminal · Esc close')].slice(0, rows);
        const index = run ? runs.indexOf(run) : 0;
        const listSize = Math.min(4, Math.max(1, rows - 9));
        const start = Math.max(0, Math.min(index - Math.floor(listSize / 2), runs.length - listSize));
        const list = runs.slice(start, start + listSize).map(item => {
          const text = fit(`${item === run ? '>' : ' '} ${item.role} ${item.id.slice(0, 8)} · ${item.status} · ${item.prompt.replace(/\s+/g, ' ')}`);
          return item === run ? theme.fg('accent', text) : text;
        });
        const heading = [theme.fg('accent', fit(`Subagents · ${runs.length} runs`)), ...list];
        if (!run) return [...heading, fit('No subagent runs yet.'), fit('Esc close')];
        const details = [
          fit(`${run.role} · ${run.status} · ${run.id}`),
          fit(`Prompt: ${run.prompt.replace(/\s+/g, ' ')}`),
          fit(`Activity: ${run.activity}`),
        ];
        const body = wrapTextWithAnsi(agentTerminalText(`${run.output}${run.error ? `\nError: ${run.error}` : ''}`) || '(Waiting for output)', Math.max(1, width));
        pageSize = Math.max(1, rows - heading.length - details.length - 2);
        offset = follow ? Math.max(0, body.length - pageSize) : Math.max(0, Math.min(offset, body.length - pageSize));
        return [
          ...heading, ...details, ...body.slice(offset, offset + pageSize),
          fit(`Lines ${offset + 1}–${Math.min(offset + pageSize, body.length)} / ${body.length} · ${follow ? 'following' : 'scrolling'}`),
          fit('Tab/←→ agent · ↑↓/PgUp/PgDn scroll · f/End follow · c cancel · Esc close'),
        ].slice(0, rows);
      },
      handleInput(data: string) {
        if (matchesKey(data, 'escape') || keys.matches(data, 'tui.select.cancel')) return close();
        const runs = source.runs();
        const run = selected();
        if (matchesKey(data, 'tab') || matchesKey(data, 'right') || matchesKey(data, 'shift+tab') || matchesKey(data, 'left')) {
          const direction = matchesKey(data, 'shift+tab') || matchesKey(data, 'left') ? -1 : 1;
          if (runs.length) selectedId = runs[(Math.max(0, run ? runs.indexOf(run) : 0) + direction + runs.length) % runs.length].runId;
          offset = 0;
          follow = true;
        } else if (matchesKey(data, 'c')) {
          if (run && isAgentActive(run)) source.cancel(run.runId);
        } else if (matchesKey(data, 'f') || matchesKey(data, 'end')) follow = true;
        else if (matchesKey(data, 'home')) { offset = 0; follow = false; }
        else if (keys.matches(data, 'tui.select.up') || matchesKey(data, 'up')) { offset--; follow = false; }
        else if (keys.matches(data, 'tui.select.down') || matchesKey(data, 'down')) { offset++; follow = false; }
        else if (keys.matches(data, 'tui.select.pageUp') || matchesKey(data, 'pageUp')) { offset -= pageSize; follow = false; }
        else if (keys.matches(data, 'tui.select.pageDown') || matchesKey(data, 'pageDown')) { offset += pageSize; follow = false; }
        tui.requestRender();
      },
      invalidate() {},
      dispose() {
        closed = true;
        unsubscribe();
        // Pi intentionally leaves custom UI promises pending on session reset.
        // Release our caller without restoring the previous session's editor.
        release();
      },
    };
  }, {
    // Use the dialog stack, not a capturing overlay: parent approval dialogs must
    // always be able to take focus, even when they start while this view is open.
    overlay: false,
  });
  await Promise.race([interaction, disposed]);
}
