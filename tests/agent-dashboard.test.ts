import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { agentTerminalText, showAgentDashboard, type AgentDashboardSource, type AgentRunView } from '../lib/src/runtime/agent-dashboard.ts';

function dashboard() {
  const runs: AgentRunView[] = [0, 1].map(index => ({
    runId: `run-${index}`, id: `agent-${index}`, role: 'Explore', prompt: `Inspect ${index}`,
    status: 'running', startedAt: Date.now(), activity: `read file-${index}`,
    output: Array.from({ length: 60 }, (_, line) => `agent ${index} line ${line}`).join('\n'),
  }));
  const listeners = new Set<() => void>();
  const cancelled: string[] = [];
  let suspended = false;
  const source: AgentDashboardSource = {
    runs: () => runs,
    subscribe: fn => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    cancel: id => { cancelled.push(id); },
    suspended: () => suspended,
  };
  let component: any;
  let refreshes = 0;
  let closes = 0;
  let finish: () => void = () => {};
  const tui = { terminal: { rows: 24, columns: 90 }, requestRender: () => { refreshes++; } };
  const ctx: any = {
    mode: 'tui', hasUI: true,
    ui: {
      notify: () => {},
      custom: (factory: any, options: any) => new Promise<void>(resolve => {
        assert.equal(options.overlay, false);
        finish = () => { closes++; component.dispose(); resolve(); };
        component = factory(tui, { fg: (_color: string, value: string) => value }, { matches: () => false }, finish);
      }),
    },
  };
  const opened = showAgentDashboard(ctx, source);
  return {
    runs, ctx, tui, cancelled, opened, listeners,
    get component() { return component; },
    get refreshes() { return refreshes; },
    get closes() { return closes; },
    render: () => component.render(tui.terminal.columns).map(stripTerminalSequences).join('\n'),
    input: (key: string) => component.handleInput(key),
    change: () => { for (const fn of listeners) fn(); },
    suspend: () => { suspended = true; for (const fn of listeners) fn(); },
  };
}

test('dashboard switches agents, scrolls, follows output, and cancels only the selected active run', async () => {
  const d = dashboard();
  assert.match(d.render(), /agent 1 line 59/);
  d.input('\x1b[A');
  assert.doesNotMatch(d.render(), /agent 1 line 59/);
  d.input('\x1b[H');
  assert.match(d.render(), /agent 1 line 0/);
  d.input('\x1b[6~');
  assert.doesNotMatch(d.render(), /agent 1 line 0\n/);
  d.input('f');
  assert.match(d.render(), /agent 1 line 59/);
  d.input('\x1b[D');
  assert.match(d.render(), /agent 0 line 59/);
  d.input('c');
  assert.deepEqual(d.cancelled, ['run-0']);
  d.runs[0].finishedAt = Date.now();
  d.runs[0].status = 'completed';
  d.input('c');
  assert.deepEqual(d.cancelled, ['run-0']);
  d.input('\t');
  assert.match(d.render(), /agent 1 line 59/);
  d.runs[1].output += '\nnew live output';
  d.change();
  assert.ok(d.refreshes > 0);
  assert.match(d.render(), /new live output/);
  d.input('\x1b');
  await d.opened;
  assert.equal(d.listeners.size, 0);
  assert.equal(d.closes, 1);
  assert.deepEqual(d.cancelled, ['run-0']);
});

test('dashboard yields to approval dialogs and disposes its subscription', async () => {
  const d = dashboard();
  d.suspend();
  await d.opened;
  assert.equal(d.closes, 1);
  assert.equal(d.listeners.size, 0);
});

test('dashboard sanitizes prompts, tool activity, output and errors; respects terminal geometry', async () => {
  const d = dashboard();
  const attack = '\x1b]52;c;secret\x07\x1b[2J\r\u202eevil';
  d.runs[1].prompt = attack;
  d.runs[1].activity = `${attack}\nlimit: 5`;
  d.runs[1].output = attack;
  d.runs[1].error = attack;
  const text = d.render();
  assert.doesNotMatch(text, /[\x1b\x07\r\u202e]/);
  assert.match(text, /\\u001b/);
  for (const rows of [1, 6, 8, 24]) {
    for (const columns of [10, 24, 90]) {
      d.tui.terminal.rows = rows;
      d.tui.terminal.columns = columns;
      const lines = d.component.render(columns);
      assert.ok(lines.length <= rows);
      assert.ok(lines.every((line: string) => visibleWidth(line) <= columns && !line.includes('\n')));
    }
  }
  d.input('\x1b');
  await d.opened;
  assert.equal(agentTerminalText('a\r\nb\tc'), 'a\nb  c');
});

test('host disposal releases the dashboard without calling done or cancelling agents', async () => {
  const d = dashboard();
  d.component.dispose();
  await d.opened;
  assert.equal(d.listeners.size, 0);
  assert.equal(d.closes, 0);
  assert.deepEqual(d.cancelled, []);
});

test('dashboard handles empty runs and non-terminal modes without custom UI', async () => {
  const d = dashboard();
  d.runs.length = 0;
  assert.match(d.render(), /No subagent runs yet/);
  d.input('c');
  d.input('\t');
  d.input('\x1b');
  await d.opened;
  let notifications = 0;
  d.ctx.mode = 'rpc';
  d.ctx.ui.custom = () => { throw Error('TUI must not open'); };
  d.ctx.ui.notify = () => { notifications++; };
  const source: AgentDashboardSource = { runs: () => [], subscribe: () => () => {}, cancel: () => {}, suspended: () => false };
  await showAgentDashboard(d.ctx, source);
  assert.equal(notifications, 1);
  d.ctx.hasUI = false;
  await showAgentDashboard(d.ctx, source);
  assert.equal(notifications, 1);
});
