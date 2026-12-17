// dsh-session-handoff: client half.
//
// Adds one labeled "交接" action under the LAST durable user message only,
// because the handoff covers the whole Session rather than that one message.
// Clicking it runs the Host `/handoff` command (index.js), which submits the
// handoff prompt to the Session; the assistant then writes the handoff
// document as its next answer. This file only triggers the command and
// reports its result.
(function (root) {
  'use strict';

  const ID = 'dsh-session-handoff';
  const NS = 'dsh-session-handoff';
  const SLOT = 'conversation.chat.user-actions';
  const ENTRY_ID = 'dsh-session-handoff';
  const OVERLAY_ID = 'dsh-session-handoff.styles';
  const COMMAND_LINE = '/handoff';

  const zh = {
    'action.label': '交接',
    'action.handoff': '生成交接文档：整理当前项目进展，供下一次全新会话继续开发',
    'notify.requested': '已提交：交接文档将作为本会话的下一条回复生成，完成后复制到新会话即可继续。',
    'notify.denied': '当前会话不支持此操作',
    'notify.commandMissing': '交接命令尚未加载，请刷新页面后重试',
  };

  const en = {
    'action.label': 'Handoff',
    'action.handoff': 'Generate a handoff document of this project for a fresh session',
    'notify.requested': 'Handoff requested: the document will arrive as the next reply in this session. Copy it into a new session to continue.',
    'notify.denied': 'This action is not available in the current session',
    'notify.commandMissing': 'The handoff command is not loaded yet. Refresh the page and retry.',
  };

  // Host theme tokens and the host action-row geometry (same metrics as the
  // shipped user-message action row), plus a visible label so the one
  // Session-scoped action stands out beside the per-message icon actions.
  const CSS = `
.dsh-handoff-actions { display: inline-flex; align-items: center; }
.dsh-handoff-action {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  padding: 0 8px; border: none; border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
  font: inherit;
  font-size: calc(12px + var(--dsh-content-font-delta, 0px));
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
}
.dsh-handoff-action svg {
  width: calc(15px + var(--dsh-content-font-delta, 0px));
  height: calc(15px + var(--dsh-content-font-delta, 0px));
  flex: none;
}
@media (hover: hover) {
  .dsh-handoff-action:hover {
    background: var(--dsw-alias-interactive-bg-hover, transparent);
    color: var(--dsw-alias-label-secondary);
  }
}
.dsh-handoff-action:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dsh-handoff-action[data-dsh-handoff-busy] svg { animation: dsh-handoff-pulse 0.9s ease-in-out infinite; }
@keyframes dsh-handoff-pulse { 50% { opacity: 0.35; } }
@media (prefers-reduced-motion: reduce) {
  .dsh-handoff-action[data-dsh-handoff-busy] svg { animation: none; }
}
.dsh-handoff-action[data-unavailable] { cursor: default; opacity: 0.4; }
@media (hover: hover) {
  .dsh-handoff-action[data-unavailable]:hover { background: transparent; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
}
`;

  /** Minimal observable store for React's useSyncExternalStore. */
  function createStore(initial) {
    let state = initial;
    const listeners = new Set();
    return {
      getSnapshot: () => state,
      set(next) {
        if (Object.is(next, state)) return;
        state = next;
        for (const listener of [...listeners]) listener();
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  }

  const lastIndex = new WeakMap();

  /** Id of the last durable user message in one chat snapshot, indexed once per snapshot. */
  function lastUserMessageId(snapshot) {
    const nodes = snapshot && snapshot.nodes;
    if (nodes === undefined || nodes === null || typeof nodes.values !== 'function') return undefined;
    let id = lastIndex.get(snapshot);
    if (id === undefined) {
      for (const node of nodes.values()) {
        if (node.kind === 'user' && node.data !== undefined && node.data.messageId !== undefined) {
          id = node.data.messageId;
        }
      }
      lastIndex.set(snapshot, id === undefined ? null : id);
      return id;
    }
    return id === null ? undefined : id;
  }

  function failureOf(result) {
    const error = result && result.error;
    if (error === undefined || error === null) return 'unknown error';
    return String(error.message || error.code || 'unknown error');
  }

  function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
  }

  function factory(require) {
    const React = require('react');
    const h = React.createElement;

    // A filled card (this session) handing off to an outlined card (the next
    // session), joined by a right-pointing arrow.
    const HANDOFF_ICON = () => h('svg', { viewBox: '0 0 16 16', 'aria-hidden': true },
      h('rect', { x: 1.5, y: 5, width: 4.5, height: 6, rx: 1.2, fill: 'currentColor' }),
      h('rect', { x: 10, y: 4.5, width: 4.5, height: 7, rx: 1.2, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.3 }),
      h('path', { d: 'M6.5 8h3', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round' }),
      h('path', { d: 'm8.2 6.2 1.8 1.8-1.8 1.8', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));

    function Styles() {
      return h('style', { 'data-dsh-handoff-styles': '' }, CSS);
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.commands', 'contextMenus'],

      apply(ctx) {
        const t = ctx.locale.bind(NS);
        // One in-flight request per Session; the key is the Session id.
        const ongoing = createStore(new Set());
        const notify = (message, success) => { ctx.contextMenus.notify(message, success); };
        ctx.effect(() => ctx.locale.register(NS, { zh, en }));

        /** Run the Host command for one Session and report its settled result. */
        async function requestHandoff(sessionId) {
          const result = await ctx.remote.commands.execute(sessionId, COMMAND_LINE, []);
          if (!result.ok) throw new Error(failureOf(result));
          if (result.value === undefined) throw new Error(t('notify.commandMissing'));
          const outcome = result.value.result;
          if (outcome.kind !== 'success') throw new Error(outcome.text);
          return outcome;
        }

        /** The handoff action, rendered only under the last durable user message. */
        function MessageActions({ messageId, sessionId, useChat, useAccess, useRemoteAccess }) {
          const lastId = useChat(lastUserMessageId);
          const busy = React.useSyncExternalStore(ongoing.subscribe, () => ongoing.getSnapshot().has(sessionId));
          const canAct = useAccess('session/prompt') && useRemoteAccess('commands/execute');
          if (lastId === undefined || messageId !== lastId) return null;

          const description = t('action.handoff');
          const click = async (event) => {
            event.preventDefault();
            if (busy) return;
            if (!canAct) { notify(t('notify.denied'), false); return; }
            ongoing.set(new Set(ongoing.getSnapshot()).add(sessionId));
            try {
              await requestHandoff(sessionId);
              notify(t('notify.requested'), true);
            } catch (error) {
              notify(messageOf(error), false);
            } finally {
              const next = new Set(ongoing.getSnapshot());
              next.delete(sessionId);
              ongoing.set(next);
            }
          };

          return h('span', { className: 'dsh-handoff-actions' },
            h('button', {
              type: 'button',
              className: 'dsh-handoff-action',
              'aria-label': description,
              title: canAct ? description : t('notify.denied'),
              'aria-disabled': canAct ? undefined : 'true',
              'data-unavailable': canAct ? undefined : '',
              'aria-busy': busy ? 'true' : undefined,
              'data-dsh-handoff-busy': busy ? '' : undefined,
              'data-action-ongoing': busy ? 'true' : undefined,
              onClick: click,
            }, h(HANDOFF_ICON), h('span', { className: 'dsh-handoff-label' }, t('action.label'))));
        }

        ctx.slots.inject(SLOT, () => ctx.slots.register({ name: SLOT, id: ENTRY_ID, order: 30 }, MessageActions));
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: OVERLAY_ID, order: 1000 }, Styles));
      },

      __internals: {
        zh,
        en,
        CSS,
        createStore,
        failureOf,
        messageOf,
        lastUserMessageId,
        COMMAND_LINE,
        SLOT,
      },
    };
  }

  root.__ModuleLoader__.load({ id: ID, factory });
})(typeof window !== 'undefined' ? window : globalThis);
