// Smoke tests for both halves of dsh-session-handoff. No browser or Harness
// needed: run with `node --test test/smoke.test.mjs`.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createContext, runInContext } from 'node:vm';

import { apply, buildHandoffMessage, COMMAND_NAME, DEFAULT_PROMPT, handoffSettled, resolvePrompt } from '../index.js';

/** Capture the effect disposers a plugin registers through ctx.effect. */
function fakeHostCtx() {
  const effects = [];
  const commands = new Map();
  return {
    effects,
    commands,
    ctx: {
      effect(fn) { const dispose = fn(); effects.push(dispose); return dispose; },
      commands: {
        register(definition) { commands.set(definition.name, definition); return () => commands.delete(definition.name); },
      },
    },
  };
}

/** Apply the Host plugin and return the registered command definition. */
function registeredCommand(config) {
  const host = fakeHostCtx();
  apply(host.ctx, config);
  assert.equal(host.commands.size, 1, 'exactly one command is registered');
  return host.commands.get(COMMAND_NAME);
}

/** A fake Agent whose session log can be extended between calls. */
function fakeAgent() {
  const events = [];
  const sent = [];
  return {
    events,
    sent,
    agent: {
      id: 'session-1',
      session: { snapshotEvents: () => events.slice() },
      followup: (message) => { sent.push(message); events.push({ type: 'user/message', data: message }); },
    },
  };
}

test('registers /handoff and submits the default prompt as a follow-up user message', () => {
  const definition = registeredCommand({});
  assert.equal(definition.name, 'handoff');
  const { agent, sent } = fakeAgent();
  const result = definition.handler({ agent, rawInput: '' });
  assert.equal(result.kind, 'success');
  assert.equal(sent.length, 1, 'followup is called once');
  const message = sent[0];
  assert.equal(message.role, 'user');
  assert.equal(message.source.kind, 'user');
  assert.deepEqual(message.content, [{ type: 'text', text: DEFAULT_PROMPT }]);
  assert.match(message.id, /^[0-9a-f-]{36}$/i, 'message carries a fresh uuid id');
  assert.match(DEFAULT_PROMPT, /8\. 下一步具体行动/);
});

test('rejects arguments without touching the agent', () => {
  const definition = registeredCommand({});
  let called = 0;
  const result = definition.handler({ agent: { followup: () => { called += 1; } }, rawInput: ' extra ' });
  assert.equal(result.kind, 'error');
  assert.equal(called, 0);
});

test('config.prompt overrides the default and blank values fall back', () => {
  const definition = registeredCommand({ prompt: '自定义提示词' });
  const { agent, sent } = fakeAgent();
  definition.handler({ agent, rawInput: '' });
  assert.equal(sent[0].content[0].text, '自定义提示词');
  assert.equal(resolvePrompt({ prompt: '   ' }), DEFAULT_PROMPT);
  assert.equal(resolvePrompt(undefined), DEFAULT_PROMPT);
  assert.notEqual(buildHandoffMessage('x').id, buildHandoffMessage('x').id, 'ids are unique');
});

test('the registered effect disposes the command', () => {
  const host = fakeHostCtx();
  apply(host.ctx, {});
  assert.equal(host.commands.size, 1);
  host.effects[0]();
  assert.equal(host.commands.size, 0);
});

test('refuses a second request until the handoff turn has ended', () => {
  const definition = registeredCommand({});
  const { agent, sent, events } = fakeAgent();
  assert.equal(definition.handler({ agent, rawInput: '' }).kind, 'success');
  // Still generating: the message is in the log but no turn/end follows it.
  const busy = definition.handler({ agent, rawInput: '' });
  assert.equal(busy.kind, 'error');
  assert.match(busy.text, /正在生成中/);
  assert.equal(sent.length, 1, 'no second message was submitted');
  events.push({ type: 'assistant/message', data: { role: 'assistant' } });
  assert.equal(definition.handler({ agent, rawInput: '' }).kind, 'error', 'assistant reply alone does not settle it');
  events.push({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  assert.equal(definition.handler({ agent, rawInput: '' }).kind, 'success', 'allowed again after the turn ends');
  assert.equal(sent.length, 2);
});

test('a request still waiting in the inbox counts as pending', () => {
  const definition = registeredCommand({});
  // The followup never reaches the log (agent busy with an earlier turn).
  const agent = { id: 'session-q', session: { snapshotEvents: () => [] }, followup: () => {} };
  assert.equal(definition.handler({ agent, rawInput: '' }).kind, 'success');
  assert.equal(definition.handler({ agent, rawInput: '' }).kind, 'error');
  assert.equal(handoffSettled([], 'missing'), false);
});

/**
 * Load client.js with a fake module loader, a fake React, and a fake ctx.
 * `execute` overrides the remote command result for failure cases; `lastId`
 * is the id the fake chat snapshot reports as its last user message (`null`
 * builds a snapshot without any durable user message).
 */
async function loadClient({ execute, lastId = 'm-1' } = {}) {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  let loaded;
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const React = {
    createElement: h,
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  };
  const entries = [];
  if (lastId !== null) {
    entries.push(['a', { kind: 'user', data: { messageId: 'm-0' } }]);
    entries.push(['c', { kind: 'user', data: { messageId: lastId } }]);
  }
  entries.push(['b', { kind: 'assistant', data: {} }]);
  const snapshot = { nodes: new Map(entries) };
  const notices = [];
  const executions = [];
  const registrations = [];
  const ctx = {
    effect(fn) { return fn(); },
    locale: { bind: () => (key) => key, register: () => () => {} },
    contextMenus: { notify: (message, ok) => notices.push({ message, ok }) },
    remote: {
      commands: {
        execute: async (...args) => {
          executions.push(args);
          return execute ? execute(...args) : { ok: true, value: { result: { kind: 'success', text: 'ok' } } };
        },
      },
    },
    slots: {
      inject: (slot, fn) => fn(),
      register: (options, component) => { registrations.push({ options, component }); return () => {}; },
    },
  };
  runInContext(source, createContext({ __ModuleLoader__: { load: (entry) => { loaded = entry; } } }));
  const plugin = loaded.factory((name) => { assert.equal(name, 'react'); return React; });
  plugin.apply(ctx);
  const MessageActions = registrations[0].component;
  const render = (overrides) => MessageActions({
    messageId: 'm-1',
    sessionId: 'session-1',
    useChat: (selector) => selector(snapshot),
    useAccess: () => true,
    useRemoteAccess: () => true,
    ...overrides,
  });
  const button = (overrides) => render(overrides).children[0];
  return { plugin, registrations, notices, executions, render, button };
}

test('client registers the user-actions entry, the style overlay, and the right injections', async () => {
  const { plugin, registrations } = await loadClient();
  // Arrays created inside the vm realm have a foreign Array.prototype, so
  // compare their JSON form rather than by deep identity.
  const json = (value) => JSON.stringify(value);
  assert.equal(json(plugin.inject), json(['slots', 'locale', 'remote', 'remote.commands', 'contextMenus']));
  assert.equal(json(registrations.map((r) => r.options.name)), json(['conversation.chat.user-actions', 'shell.overlay']));
  assert.equal(registrations[0].options.id, 'dsh-session-handoff');
});

test('renders only under the last durable user message', async () => {
  const { render } = await loadClient({ lastId: 'm-1' });
  assert.equal(render({ messageId: 'm-0' }), null, 'an earlier message shows no handoff action');
  assert.equal(render({ messageId: 'm-1' }).type, 'span');
  const { render: renderNone } = await loadClient({ lastId: null });
  assert.equal(renderNone({ messageId: 'm-1' }), null, 'no durable user message means no action');
});

test('the action carries a visible label and a descriptive accessible name', async () => {
  const { button } = await loadClient();
  const element = button();
  assert.equal(element.type, 'button');
  assert.equal(element.props['aria-label'], 'action.handoff');
  const label = element.children[1];
  assert.equal(label.children[0], 'action.label');
  assert.equal(element.props['aria-busy'], undefined);
});

test('clicking the action runs /handoff for the session and reports success', async () => {
  const { button, notices, executions } = await loadClient();
  await button().props.onClick({ preventDefault() {} });
  assert.equal(JSON.stringify(executions), JSON.stringify([['session-1', '/handoff', []]]));
  assert.equal(JSON.stringify(notices), JSON.stringify([{ message: 'notify.requested', ok: true }]));
});

test('a settled command error is shown and the busy state clears', async () => {
  const { button, notices } = await loadClient({
    execute: async () => ({ ok: true, value: { result: { kind: 'error', text: '交接文档正在生成中' } } }),
  });
  await button().props.onClick({ preventDefault() {} });
  assert.deepEqual(notices, [{ message: '交接文档正在生成中', ok: false }]);
  assert.equal(button().props['aria-busy'], undefined, 'not busy afterwards');
});

test('an unloaded command is reported', async () => {
  const { button, notices } = await loadClient({ execute: async () => ({ ok: true, value: undefined }) });
  await button().props.onClick({ preventDefault() {} });
  assert.deepEqual(notices, [{ message: 'notify.commandMissing', ok: false }]);
});

test('the action is inert when access is denied', async () => {
  const { button, notices, executions } = await loadClient();
  const element = button({ useAccess: () => false });
  assert.equal(element.props['aria-disabled'], 'true');
  await element.props.onClick({ preventDefault() {} });
  assert.equal(executions.length, 0);
  assert.deepEqual(notices, [{ message: 'notify.denied', ok: false }]);
});
