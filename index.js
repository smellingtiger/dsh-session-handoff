// Host half of dsh-session-handoff.
//
// Registers one human command, `/handoff`. Its handler submits the handoff
// prompt to the calling Agent as an ordinary follow-up user message, so the
// assistant writes the handoff document as its next answer in this Session.
// While that answer is still being written, a second `/handoff` is refused so
// the Session never queues two identical handoff requests. The prompt itself is
// configurable through the Loader row's `config.prompt`.
import { randomUUID } from 'node:crypto';

export const COMMAND_NAME = 'handoff';
export const inject = ['commands'];

/** Default handoff prompt; the row's `config.prompt` replaces it when set. */
export const DEFAULT_PROMPT = [
  '为下一次全新会话生成一份完整的交接文档。',
  '',
  '包括：',
  '1. 最终目标',
  '2. 当前进度',
  '3. 已经做出的关键决策及原因',
  '4. 已修改的文件',
  '5. 已验证的结果',
  '6. 失败过的尝试及原因',
  '7. 尚未解决的问题',
  '8. 下一步具体行动',
  '',
  '确保下一个AI无需重新探索整个项目，',
  '就可以准确地继续工作。',
].join('\n');

const USAGE = '用法：/handoff（不接受参数）';
const BUSY = '交接文档正在生成中，请等待当前回复完成后再试。';
const REQUESTED = '已提交交接文档生成请求，AI 正在整理当前项目进展…';

/** Resolve the effective prompt from the raw row config. */
export function resolvePrompt(config) {
  const prompt = config && typeof config === 'object' ? config.prompt : undefined;
  return typeof prompt === 'string' && prompt.trim() !== '' ? prompt : DEFAULT_PROMPT;
}

/**
 * Build the identified user message the Agent receives. This mirrors the
 * Harness `createUserMessage()` shape without importing a shipped package:
 * a fresh id, the user role, text content, and the user source.
 */
export function buildHandoffMessage(prompt) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: prompt }],
    source: { kind: 'user' },
  };
}

/**
 * Whether the turn that carries the handoff message has already ended.
 * Derived from the log alone, so it needs no listener or timer: a message
 * still waiting in the inbox is not in the log yet, and a `turn/end` after
 * it (completed, cancelled, or failed) settles the request.
 */
export function handoffSettled(events, messageId) {
  let index = -1;
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    if (event.type === 'user/message' && event.data !== undefined && event.data.id === messageId) {
      index = i;
      break;
    }
  }
  if (index < 0) return false;
  for (let i = index + 1; i < events.length; i += 1) {
    if (events[i].type === 'turn/end') return true;
  }
  return false;
}

export function apply(ctx, config) {
  const prompt = resolvePrompt(config);
  /** Handoff message id of the latest unsettled request, keyed by Session id. */
  const pending = new Map();
  ctx.effect(() => ctx.commands.register({
    name: COMMAND_NAME,
    description: '生成交接文档：整理当前项目进展，供下一次全新会话继续开发',
    handler: ({ agent, rawInput }) => {
      if (rawInput.trim() !== '') return { kind: 'error', text: USAGE };
      const previous = pending.get(agent.id);
      if (previous !== undefined && !handoffSettled(agent.session.snapshotEvents(), previous)) {
        return { kind: 'error', text: BUSY };
      }
      const message = buildHandoffMessage(prompt);
      pending.set(agent.id, message.id);
      agent.followup(message);
      return { kind: 'success', text: REQUESTED };
    },
  }), 'dsh-session-handoff: /handoff command');
}
