import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installGovernance } from '../lib/src/features/permissions.ts';
import { harness } from './helper.ts';

async function until(predicate: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Timed out waiting for child state');
}

function liveChildren() {
  const children: any[] = [];
  const create: any = async (options: any) => {
    let subscriber: (event: any) => void = () => {};
    let finish: () => void = () => {};
    const child: any = {
      options, messages: [], disposed: false, unsubscribed: false, started: false, aborted: false,
      bindExtensions: async () => {},
      subscribe: (fn: any) => { subscriber = fn; return () => { child.unsubscribed = true; subscriber = () => {}; }; },
      emit: (event: any) => subscriber(event),
      prompt: async (prompt: string) => {
        child.promptText = prompt;
        child.started = true;
        await new Promise<void>(resolve => { finish = resolve; });
        child.messages = [{ role: 'assistant', content: [{ type: 'text', text: prompt }], stopReason: 'stop' }];
      },
      finish: () => finish(),
      abort: async () => { child.aborted = true; finish(); },
      dispose: () => { child.disposed = true; },
    };
    children.push(child);
    return { session: child };
  };
  return { children, create };
}

function dashboardUI(h: Awaited<ReturnType<typeof harness>>) {
  let component: any;
  let closed = false;
  const statuses: (string | undefined)[] = [];
  h.ctx.ui.setStatus = (_key: string, value: string | undefined) => statuses.push(value);
  h.ctx.ui.custom = (factory: any) => new Promise<void>(resolve => {
    component = factory(
      { terminal: { rows: 35, columns: 180 }, requestRender: () => {} },
      { fg: (_key: string, value: string) => value },
      { matches: () => false },
      () => { closed = true; component.dispose(); resolve(); },
    );
  });
  return {
    get closed() { return closed; },
    statuses,
    render: () => component.render(180).join('\n'),
    input: (key: string) => component.handleInput(key),
    open: () => h.commands.get('agents').handler('', h.ctx),
  };
}

test('separate child sessions, bounded concurrency, sibling failures retained and cleanup', async t => {
  let active = 0;
  let peak = 0;
  let disposed = 0;
  const create: any = async (options: any) => {
    assert.ok(options.tools.includes('read'));
    assert.ok(!options.tools.includes('Agent'));
    const session: any = {
      messages: [],
      bindExtensions: async () => {},
      subscribe: () => () => {},
      abort: async () => {},
      dispose: () => disposed++,
      prompt: async (prompt: string) => {
        active++;
        peak = Math.max(peak, active);
        try {
          await new Promise(r => setTimeout(r, 10));
          if (prompt === 'fail') throw Error('child failure');
          session.messages = [{ role: 'assistant', content: [{ type: 'text', text: prompt }], stopReason: 'stop' }];
        } finally {
          active--;
        }
      },
    };
    return { session };
  };
  const h = await harness(pi => installGovernance(pi, create));
  t.after(() => h.close());
  const result = await h.call('AgentBatch', {
    agents: Array.from({ length: 8 }, (_, i) => ({
      prompt: i === 3 ? 'fail' : 'child ' + i,
      subagent_type: 'Explore',
    })),
  });
  assert.equal(result.details.reports.length, 8);
  assert.equal(result.details.reports.filter((r: any) => r.status === 'failed').length, 1);
  assert.ok(peak <= 4);
  assert.equal(disposed, 8);
});

test('Explore child receives read-only tools and cancellation releases its session', async t => {
  let disposed = false;
  const create: any = async (options: any) => {
    assert.ok(!options.tools.includes('bash'));
    return {
      session: {
        messages: [],
        bindExtensions: async () => {},
        subscribe: () => () => {},
        prompt: async () => {},
        abort: async () => {},
        dispose: () => {
          disposed = true;
        },
      },
    };
  };
  const h = await harness(pi => installGovernance(pi, create));
  t.after(() => h.close());
  await h.call('Agent', { prompt: 'inspect', subagent_type: 'Explore' });
  assert.equal(disposed, true);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(h.call('Agent', { prompt: 'inspect' }, controller.signal));
});

test('real SDK child binds policy extension and denies forbidden child tool calls', async t => {
  const { createAgentSession } = await import('@earendil-works/pi-coding-agent');
  let blocked = false;
  const create: any = async (options: any) => {
    const extension = options.resourceLoader.getExtensions().extensions[0];
    const gate = extension.handlers.get('tool_call')[0];
    blocked = (await gate({ toolName: 'bash', input: { command: 'echo forbidden' } }))?.block === true;
    const result = await createAgentSession(options);
    result.session.prompt = async () => {};
    return result;
  };
  const h = await harness(pi => installGovernance(pi, create));
  t.after(() => h.close());
  h.ctx.model = {
    id: 'offline-test',
    name: 'Offline test',
    provider: 'anthropic',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 8192,
  };
  await h.call('Agent', { prompt: 'inspect', subagent_type: 'Explore' });
  assert.equal(blocked, true);
});

test('saved child ID resumes its session and cannot change role', async t => {
  let invocations = 0;
  const create: any = async (options: any) => {
    if (invocations++) {
      assert.ok(options.sessionManager.getEntries().some((e: any) => e.type === 'message' && e.message.role === 'user'));
    }
    const session: any = {
      messages: [],
      bindExtensions: async () => {},
      subscribe: () => () => {},
      abort: async () => {},
      dispose: () => {},
      prompt: async (prompt: string) => {
        options.sessionManager.appendMessage({ role: 'user', content: prompt, timestamp: Date.now() });
        session.messages = [{ role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop' }];
      },
    };
    return { session };
  };
  const h = await harness(pi => installGovernance(pi, create));
  t.after(() => h.close());
  const first = await h.call('Agent', { prompt: 'inspect', subagent_type: 'Explore' });
  const next = await h.call('Agent', { prompt: 'continue', resume: first.details.id });
  assert.equal(next.details.id, first.details.id);
  await assert.rejects(
    h.call('Agent', { prompt: 'change role', resume: first.details.id, subagent_type: 'general-purpose' }),
    /original role/,
  );
});

test('dashboard streams assistant text and tool output, excludes reasoning, cancels and cleans up', async t => {
  const { children, create } = liveChildren();
  const h = await harness(pi => installGovernance(pi, create));
  t.after(() => h.close());
  const ui = dashboardUI(h);
  assert.ok(h.shortcuts.has('ctrl+shift+a'));
  const result = h.call('Agent', { prompt: 'inspect', subagent_type: 'Explore' });
  const rejected = assert.rejects(result, /cancelled/);
  await until(() => children[0]?.started);
  const opened = ui.open();
  const child = children[0];
  child.emit({ type: 'message_start', message: { role: 'assistant' } });
  child.emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'secret reasoning' } });
  child.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'live answer' } });
  child.emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'live answer' }] } });
  child.emit({ type: 'tool_execution_start', toolCallId: 'tool', toolName: 'read', args: { path: 'example.ts' } });
  assert.match(ui.render(), /Activity: read: path: example.ts/);
  child.emit({ type: 'tool_execution_update', toolCallId: 'tool', partialResult: { content: [{ type: 'text', text: 'partial' }] } });
  child.emit({ type: 'tool_execution_end', toolCallId: 'tool', result: { content: [{ type: 'text', text: 'partial result' }] } });
  const rendered = ui.render();
  assert.equal(rendered.match(/live answer/g)?.length, 1);
  assert.match(rendered, /partial result/);
  assert.doesNotMatch(rendered, /secret reasoning/);
  ui.input('c');
  await rejected;
  assert.equal(child.aborted, true);
  assert.equal(child.disposed, true);
  assert.equal(child.unsubscribed, true);
  assert.match(ui.render(), /cancelled/);
  assert.equal(ui.statuses.at(-1), undefined);
  ui.input('\x1b');
  await opened;
});

test('queued cancellation releases no occupied slot; cancelling an active run leaves siblings intact', async t => {
  const { children, create } = liveChildren();
  const h = await harness(pi => installGovernance(pi, create));
  t.after(() => h.close());
  const ui = dashboardUI(h);
  const batch = h.call('AgentBatch', {
    agents: Array.from({ length: 6 }, (_, index) => ({ prompt: `child ${index}`, subagent_type: 'Explore' })),
  });
  await until(() => children.filter(child => child.started).length === 4);
  const opened = ui.open();
  assert.match(ui.render(), /queued/);
  ui.input('c'); // Last run is child 5, queued.
  await until(() => ui.render().includes('cancelled'));
  assert.equal(children.length, 4);
  ui.input('\x1b[C'); // Wrap to child 0, running.
  ui.input('c');
  await until(() => children.length === 5 && children[4].started);
  assert.equal(children.find(child => child.promptText === 'child 0').aborted, true);
  assert.ok(children.filter(child => child.promptText !== 'child 0').every(child => !child.aborted));
  for (const child of children) child.finish();
  const result = await batch;
  assert.equal(result.details.reports.filter((report: any) => report.status === 'completed').length, 4);
  assert.equal(result.details.reports.filter((report: any) => report.status === 'failed').length, 2);
  assert.ok(children.every(child => child.disposed));
  ui.input('\x1b');
  await opened;
});

test('dashboard closes before parent approval and policy is revalidated afterward', async t => {
  const { children, create } = liveChildren();
  const h = await harness(pi => installGovernance(pi, create));
  t.after(() => h.close());
  const ui = dashboardUI(h);
  const pending = h.call('Agent', { prompt: 'edit' });
  await until(() => children[0]?.started);
  const opened = ui.open();
  let answer: (value: string) => void = () => {};
  let prompted = false;
  h.ctx.ui.select = async () => {
    prompted = true;
    assert.equal(ui.closed, true);
    return new Promise<string>(resolve => { answer = resolve; });
  };
  const extension = children[0].options.resourceLoader.getExtensions().extensions[0];
  const gate = extension.handlers.get('tool_call')[0];
  const approval = gate({ toolName: 'write', input: { path: 'file.txt', content: 'text' } });
  await until(() => prompted);
  assert.ok(ui.statuses.some(status => status?.includes('1 awaiting approval')));
  await opened;
  h.runtime.config.permissions.deny.push('Write(**)');
  answer('Allow once');
  assert.equal((await approval).block, true);
  children[0].finish();
  await pending;
});

test('parent cancellation stops active and queued children; dashboard history stays session-local', async t => {
  const { children, create } = liveChildren();
  const h = await harness(pi => installGovernance(pi, create));
  t.after(() => h.close());
  const ui = dashboardUI(h);
  const controller = new AbortController();
  const batch = h.call('AgentBatch', { agents: Array.from({ length: 8 }, () => ({ prompt: 'old session', subagent_type: 'Explore' })) }, controller.signal);
  await until(() => children.filter(child => child.started).length === 4);
  const opened = ui.open();
  controller.abort();
  await batch;
  assert.equal(children.length, 4);
  assert.ok(children.every(child => child.aborted && child.disposed));
  await h.emit('session_shutdown', { reason: 'switch' });
  await opened;
  h.runtime.ready = true;
  const reopened = ui.open();
  assert.match(ui.render(), /No subagent runs yet/);
  ui.input('\x1b');
  await reopened;
});

test('shutdown cancels running work, prevents stale child calls and clears the dashboard', async t => {
  const { children, create } = liveChildren();
  const h = await harness(pi => installGovernance(pi, create));
  t.after(() => h.close());
  const ui = dashboardUI(h);
  const pending = h.call('Agent', { prompt: 'old child', subagent_type: 'Explore' });
  const rejected = assert.rejects(pending, /Parent session/);
  await until(() => children[0]?.started);
  const opened = ui.open();
  const extension = children[0].options.resourceLoader.getExtensions().extensions[0];
  const gate = extension.handlers.get('tool_call')[0];
  await h.emit('session_shutdown', { reason: 'switch' });
  await rejected;
  await opened;
  assert.equal((await gate({ toolName: 'read', input: { path: 'file.txt' } })).block, true);
  assert.ok(children[0].aborted && children[0].disposed);
});

test('non-TUI command reports failures and completed output without opening custom UI', async t => {
  const h = await harness(pi => installGovernance(pi, async () => { throw Error('startup failed'); }));
  t.after(() => h.close());
  await assert.rejects(h.call('Agent', { prompt: 'inspect', subagent_type: 'Explore' }), /startup failed/);
  h.ctx.mode = 'rpc';
  h.ctx.ui.custom = () => { throw Error('Must not create a TUI'); };
  let message = '';
  h.pi.sendMessage = (value: any) => { message = value.content; };
  await h.commands.get('agents').handler('', h.ctx);
  assert.match(message, /failed/);
  assert.match(message, /startup failed/);
});

test('timeouts are failures, turn limits remain distinct and both release child sessions', async t => {
  const { children, create } = liveChildren();
  const h = await harness(pi => installGovernance(pi, create));
  t.after(() => h.close());
  const ui = dashboardUI(h);
  const timeout = h.call('Agent', { prompt: 'timeout', subagent_type: 'Explore', timeout: 40 });
  const rejected = assert.rejects(timeout, /timeout/i);
  await until(() => children[0]?.started);
  const opened = ui.open();
  await rejected;
  assert.match(ui.render(), /failed/);
  assert.ok(children[0].aborted && children[0].disposed);
  ui.input('\x1b');
  await opened;
  const limited = h.call('Agent', { prompt: 'limited', subagent_type: 'Explore', max_turns: 1 });
  await until(() => children[1]?.started);
  children[1].emit({ type: 'turn_end', message: { content: [{ type: 'toolCall' }] } });
  assert.equal((await limited).details.status, 'turn_limit');
  assert.ok(children[1].aborted && children[1].disposed);
});

test('dashboard bounds finished history and live output while preserving saved resume IDs', async t => {
  const create: any = async () => {
    let subscriber: (event: any) => void = () => {};
    const session: any = {
      messages: [], bindExtensions: async () => {}, abort: async () => {}, dispose: () => {},
      subscribe: (fn: any) => { subscriber = fn; return () => {}; },
      prompt: async () => {
        subscriber({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'discarded-prefix' + 'x'.repeat(70000) } });
        session.messages = [{ role: 'assistant', content: [{ type: 'text', text: 'final answer' }], stopReason: 'stop' }];
      },
    };
    return { session };
  };
  const h = await harness(pi => installGovernance(pi, create));
  t.after(() => h.close());
  const ids = [];
  for (let index = 0; index < 41; index++) ids.push((await h.call('Agent', { prompt: `inspect ${index}`, subagent_type: 'Explore' })).details.id);
  h.ctx.mode = 'rpc';
  let message = '';
  h.pi.sendMessage = (value: any) => { message = value.content; };
  await h.commands.get('agents').handler('', h.ctx);
  assert.ok(!message.includes(ids[0]));
  assert.ok(message.includes(ids[1]));
  assert.ok(message.includes(ids[40]));
  assert.doesNotMatch(message, /discarded-prefix/);
  assert.equal(message.match(/Explore · completed/g)?.length, 40);
});
