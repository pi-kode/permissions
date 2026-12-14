import { getMarkdownTheme, truncateToVisualLines, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Markdown, matchesKey, stripTerminalSequences, truncateToWidth } from '@earendil-works/pi-tui';

import type { Mode } from './config.ts';
import { renderOptionCard } from './option-picker.ts';

export type ReturnMode = Exclude<Mode, 'plan'>;

export interface PlanReviewRequest {
  requestId: string;
  planId: string;
  revision: string;
  body: string;
  returnMode: ReturnMode;
}

export type PlanReviewResponse = Pick<PlanReviewRequest, 'requestId' | 'planId' | 'revision' | 'returnMode'> & (
  | { decision: 'accept' | 'dismiss' | 'leave' }
  | { decision: 'revise'; feedback?: string }
  | { decision: 'edit'; body: string }
);

const returnModes: Record<ReturnMode, [string, string]> = {
  safe: ['Auto Accept', 'Workspace reads and non-dangerous read-only commands are allowed; other operations need approval.'],
  ask: ['Ask Everything', 'Every operation subject to permission policy needs approval.'],
  fullAccess: ['Full Access', 'Edits and shell can run without approval unless explicitly denied.'],
  acceptEdits: ['Accept Edits', 'Workspace edits are allowed unless restricted by a rule.'],
  dontAsk: ['Don’t Ask', 'Operations without an allow decision are denied.'],
  bypassPermissions: ['Bypass Permissions', 'Operations not restricted by a rule can run without approval.'],
};

function terminalText(body: string): string {
  // Render control characters as text; an artifact must not control the review surface.
  return body.replace(/\r\n/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

function selectReview(
  ctx: ExtensionContext, title: string, effect: string, body: string, options: string[], signal: AbortSignal,
): Promise<string | undefined> {
  if (ctx.mode !== 'tui' || !ctx.ui.custom) return ctx.ui.select(`${title}\n${effect}\n\n${body}`, options, { signal });
  return ctx.ui.custom<string | undefined>((tui, uiTheme, keys, done) => {
    let selected = 0;
    let offset = 0;
    let pageSize = 1;
    let widthCache = 0;
    let showSource = false;
    let lines: string[] = [];
    let actionableAt: { rows: number; columns: number } | undefined;
    const theme = getMarkdownTheme();
    const markdown = new Markdown(body, 0, 0, {
      ...theme,
      // pi styles the generated subsection prefix separately from the heading text.
      heading: text => /^#{3,6} $/.test(stripTerminalSequences(text)) ? '' : theme.heading(text),
    });
    const cancel = () => done(undefined);
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
    const wrap = (text: string, width: number) => truncateToVisualLines(text, Infinity, width).visualLines;
    return {
      render(width) {
        if (width !== widthCache) {
          widthCache = width;
          // Keep the approval surface non-interactive: remove Markdown's terminal hyperlinks.
          lines = showSource ? wrap(body, width) : markdown.render(width).map(
            line => line.replace(/\x1b\]8;;[^\x1b\x07]*(?:\x1b\\|\x07)/g, ''),
          );
        }
        const heading = wrap(`${title}\n${effect}`, width);
        const actions = options.flatMap((label, index) =>
          renderOptionCard(uiTheme, { label }, width, selected === index),
        );
        const toggle = showSource ? 'rendered view' : 'source view';
        const hint = wrap(`↑↓ / PgUp / PgDn: scroll · r: ${toggle} · Tab: focus · Enter: choose · Esc: dismiss`, width);
        const { rows, columns } = tui.terminal;
        // The overlay owns these rows. Budget for the blank line and the one-line range indicator, too.
        pageSize = rows - heading.length - actions.length - hint.length - 2;
        if (pageSize < 1) {
          actionableAt = undefined;
          return wrap('Resize the terminal to review the plan, or press Esc to dismiss.', width).slice(0, rows);
        }
        actionableAt = { rows, columns };
        offset = Math.max(0, Math.min(offset, lines.length - pageSize));
        const start = lines.length ? offset + 1 : 0;
        const end = Math.min(offset + pageSize, lines.length);
        const range = truncateToWidth(`${showSource ? 'Source' : 'Rendered'} · Lines ${start}–${end} of ${lines.length}`, width);
        return [...heading, '', ...lines.slice(offset, end), range, ...actions, ...hint];
      },
      handleInput(data: string) {
        if (matchesKey(data, 'escape') || keys.matches(data, 'tui.select.cancel')) return cancel();
        if (actionableAt?.rows !== tui.terminal.rows || actionableAt.columns !== tui.terminal.columns) return;
        if (matchesKey(data, 'enter') || keys.matches(data, 'tui.input.submit')) return done(options[selected]);
        if (matchesKey(data, 'r')) {
          showSource = !showSource;
          offset = 0;
          widthCache = 0;
        } else if (keys.matches(data, 'tui.input.tab')) selected = (selected + 1) % options.length;
        else if (matchesKey(data, 'shift+tab')) selected = (selected + options.length - 1) % options.length;
        else if (keys.matches(data, 'tui.select.up')) offset--;
        else if (keys.matches(data, 'tui.select.down')) offset++;
        else if (keys.matches(data, 'tui.select.pageUp')) offset -= pageSize;
        else if (keys.matches(data, 'tui.select.pageDown')) offset += pageSize;
        tui.requestRender();
      },
      invalidate() { widthCache = 0; actionableAt = undefined; markdown.invalidate(); },
      dispose() { signal.removeEventListener('abort', cancel); },
    };
  }, {
    overlay: true,
    overlayOptions: { width: '100%', maxHeight: '100%', margin: { left: 1, right: 1 } },
    blocked: { kind: 'question', message: title },
  });
}

function dismissOnAbort<T>(signal: AbortSignal, dismissed: T, prompt: () => Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.resolve(dismissed);
  return new Promise((resolve, reject) => {
    const abort = () => resolve(dismissed);
    signal.addEventListener('abort', abort, { once: true });
    // The host editor API does not take a signal. Release the review queue even if its reply never arrives.
    void prompt().then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export class Approvals {
  private tail: Promise<unknown> = Promise.resolve();

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const next = this.tail.then(action, action);
    this.tail = next.catch(() => {});
    return next;
  }

  request(ctx: ExtensionContext, title: string, detail: string, signal?: AbortSignal): Promise<boolean> {
    return this.enqueue(async () => {
      if (!ctx.hasUI || signal?.aborted) return false;
      return (await ctx.ui.select(`${title}\n${detail}`, ['Allow once', 'Deny'], { signal })) === 'Allow once';
    });
  }

  review(ctx: ExtensionContext, request: PlanReviewRequest, signal: AbortSignal, allowLeave = false): Promise<PlanReviewResponse> {
    const { body, ...identity } = request;
    const dismiss = { ...identity, decision: 'dismiss' } as const;
    return this.enqueue(() => dismissOnAbort<PlanReviewResponse>(signal, dismiss, async () => {
      if (!ctx.hasUI || signal.aborted) return dismiss;
      const [mode, effect] = returnModes[request.returnMode];
      const accept = `Approve and continue in ${mode}`;
      const leave = `Leave without approving (restore ${mode})`;
      const hasDraft = !!body.trim();
      const options = ['Keep planning'];
      if (hasDraft) options.push('Edit plan', accept);
      if (allowLeave) options.push(leave);
      // Standard UI transport binds each reply to its own dialog ID. Never parse a title to route approval.
      const answer = await selectReview(
        ctx, hasDraft ? `Review plan · Revision ${request.revision.slice(0, 12)}` : 'Leave Plan mode?',
        `${mode}: ${effect}`, hasDraft ? terminalText(body) : 'There is no draft to approve yet.', options, signal,
      );
      if (signal.aborted) return dismiss;
      if (allowLeave && answer === leave) return { ...identity, decision: 'leave' };
      if (!hasDraft) return dismiss;
      if (answer === accept) return { ...identity, decision: 'accept' };
      if (answer === 'Keep planning') {
        const feedback = (await ctx.ui.input('Optional feedback for the plan', '', { signal }))?.trim();
        return signal.aborted ? dismiss : { ...identity, decision: 'revise', feedback };
      }
      if (answer === 'Edit plan') {
        const edited = await ctx.ui.editor('Edit plan (changes require a new review)', body);
        return edited === undefined || signal.aborted ? dismiss : { ...identity, decision: 'edit', body: edited };
      }
      return dismiss;
    }));
  }
}
