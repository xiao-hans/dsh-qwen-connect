// test/unit/stall-guard.test.mjs
//
// 「宣告下一步却没调工具就 stop」的判定口径锁定。
// 样本取自真实多轮会话收尾正文。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CONTINUE_PROMPT,
  detectStall,
  installStallGuard,
  looksLikeAbandonedStep,
  summarizeTurn,
} from '../../lib/stall-guard.js';

const ABANDONED = [
  '我的上一次编辑把 `ScriptedRegistrar` 的类体删坏了（L85 是真错，其余是 androidTest 源集的 LSP 陈旧噪声）。整份重写干净：',
  '以 Gradle 为准。先把故障脚本改成共享计数器（这样显式 retry 能在同一 script 上放行），再编译上机：',
  '开始。先登记任务，再从低影响项跑起：显式 shutdown → 进程退出后已存配置恢复 → 键盘热插拔（物理拔插需要你配合）。',
  '接缝通了，真机层解锁。我先把跨进程与 Parcel 的自动化测试写进 instrumented 源集（只新增文件，不碰你的接缝改动）。',
];

const FINISHED = [
  '状态标为 **待修复、待验证**。文档引用与差异检查通过。',
  '未覆盖：HOTPLUG/IDENTITY 物理热插拔、RECOVER 枚举异常注入、LIFE-01 显式 shutdown、§6.1 宿主恢复。',
  '再补 JVM 注入用例——需要我来做的话说一声。',
  '其中 ② 是纯本机可完成的，要我现在做就说一声。',
  '需要我直接按这个顺序在设备上开始跑第一类吗？',
  '请在设备端重新开启 adb（网络调试或重插 USB），恢复后我立刻重编并跑 `UsbStartupFailureTest` 四项，再同步 06/08/09/待收口。',
  'Flex3 目前 adb 离线，设备重新上线后把新地址给我即可续跑设备侧。',
  '以后你提到「待办清单」或「待收口事项」，我会优先查看： `docs/reports/2026-10-26_待收口事项.md` 以这份文档的最新状态为准。',
  '可以，主人。以后遇到大任务，我会先查技能列表（skills_list）看有无匹配的技能或插件，命中则加载后再动手；无匹配才直接执行。查询本身开销极小，只在任务开始时做一次。',
  '**等拍板的两件事**（不影响今晚 17:45 五步轮，链路正常待命）：\n1. **定时任务 5 个作业全挂 400**：上游把 gpt-6-luna 从 chat completions 通道下了。修法二选一：改任务模型或切 responses 通道 provider。**推荐先跑 `probe --ping` 实测哪个模型可用再改**，等你一句话我来改。\n2. 4 个未推送提交 + 评审、安装包重建——你自己的节奏，我不催。',
  '推荐先跑 probe --ping 实测哪个模型可用再改，等你一句话我来改。',
  '推荐先跑实测，等你一句话我来改。',
  '方案 A 还是 B 由你决定，等你发话我就动手。',
  '只要你一句话我就改。',
  '先备份当前的配置文件，等你拍板我再改。',
  '先备份当前的配置文件，等你点头我再改。',
  '',
];

test('宣告了下一步却停下的收尾 → 判定为半途停止', () => {
  for (const text of ABANDONED) {
    assert.equal(looksLikeAbandonedStep(text), true, text);
    const res = detectStall(text);
    assert.equal(res.stall, true, text);
    assert.equal(res.verdict, 'stall', text);
    assert.equal(res.prompt, CONTINUE_PROMPT);
  }
});

test('总结、提问、交还用户操作、确认长期规则的收尾 → 不续跑', () => {
  for (const text of FINISHED) {
    assert.equal(looksLikeAbandonedStep(text), false, text);
    const res = detectStall(text);
    assert.equal(res.stall, false, text);
    assert.equal(res.prompt, null, text);
  }
  assert.equal(detectStall(FINISHED[7]).verdict, 'standing-rule');
  assert.equal(detectStall(FINISHED[8]).verdict, 'standing-rule');
});

test('已经有工具调用的步（toolCallCount > 0）→ verdict=had-tools 不续跑', () => {
  const res = detectStall(ABANDONED[0], { toolCallCount: 1 });
  assert.equal(res.stall, false);
  assert.equal(res.verdict, 'had-tools');
});

test('summarizeTurn 只取本轮最后一步的 toolCallCount 与正文（多步轮在最后一步漏调工具仍能识别）', () => {
  const session = {
    events: [
      { type: 'turn/start', data: { turn: 2 } },
      {
        type: 'assistant/message',
        data: {
          turn: 2,
          step: 1,
          message: {
            source: { provider: 'qwenwork' },
            content: [{ type: 'tool-call', id: 'c1', name: 'bash', input: {} }],
          },
        },
      },
      {
        type: 'assistant/message',
        data: {
          turn: 2,
          step: 2,
          message: {
            source: { provider: 'qwenwork' },
            content: [{ type: 'text', text: ABANDONED[1] }],
          },
        },
      },
    ],
  };
  const summary = summarizeTurn(session, 2);
  assert.deepEqual(summary, {
    provider: 'qwenwork',
    text: ABANDONED[1],
    toolCallCount: 0,
  });
});

test('summarizeTurn 遇到 interrupted: true 的 assistant/message 时返回 null，不触发误续跑', () => {
  const session = {
    events: [
      { type: 'turn/start', data: { turn: 1 } },
      {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          interrupted: true,
          message: {
            source: { provider: 'qwenwork' },
            content: [{ type: 'text', text: ABANDONED[0] }],
          },
        },
      },
    ],
  };
  assert.equal(
    summarizeTurn(session, 1, {
      source: { provider: 'qwenwork' },
      content: [{ type: 'text', text: ABANDONED[0] }],
    }),
    null,
  );
});

test('installStallGuard 支持 getOptions 热切换且保留 stopped 锁定、兼容 DSH 0.3 inbox', async () => {
  const handlers = new Map();
  const ctx = {
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => {};
    },
  };
  let dynamicOpts = { enabled: false, maxContinues: 2 };
  const dispose = installStallGuard(ctx, { getOptions: () => dynamicOpts });

  const session = { events: [] };
  const steered = [];
  const agent = {
    session,
    inbox: {
      hasPending: false,
      nextTurn: [],
      nextStep: [],
    },
    steer(msg) {
      steered.push(msg);
    },
  };
  const msgEv = {
    type: 'assistant/message',
    data: {
      turn: 1,
      message: { source: { provider: 'qwenwork' }, content: [{ type: 'text', text: ABANDONED[0] }] },
    },
  };
  session.events.push(msgEv);
  for (const fn of handlers.get('session/event') ?? []) fn(session, msgEv);
  for (const fn of handlers.get('agent/turn-stopping') ?? []) {
    await fn({ agent, turn: 1, signal: new AbortController().signal });
  }
  assert.equal(steered.length, 0, 'enabled=false 时应跳过续跑');

  // 关闭期间发生 aborted turn/end，再热切回开启，stopped 锁定仍必须生效
  for (const fn of handlers.get('session/event') ?? []) {
    fn(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } });
  }
  dynamicOpts = { enabled: true, maxContinues: 2 };
  for (const fn of handlers.get('agent/turn-stopping') ?? []) {
    await fn({ agent, turn: 1, signal: new AbortController().signal });
  }
  assert.equal(steered.length, 0, '热切回开启后 stopped 锁仍不得丢失');

  // 用户真实消息解锁后再开启，若 nextStep/nextTurn 非空（DSH 0.3 inbox）仍让位
  const userEv = { type: 'user/message', data: { source: { kind: 'user' } } };
  for (const fn of handlers.get('session/event') ?? []) fn(session, userEv);
  agent.inbox.nextStep = [{ id: 'queued' }];
  for (const fn of handlers.get('agent/turn-stopping') ?? []) {
    await fn({ agent, turn: 2, signal: new AbortController().signal });
  }
  assert.equal(steered.length, 0, 'nextStep 非空时应让位给排队输入');

  agent.inbox.nextStep = [];
  for (const fn of handlers.get('agent/turn-stopping') ?? []) {
    await fn({ agent, turn: 2, signal: new AbortController().signal });
  }
  assert.equal(steered.length, 1, '解锁且收件箱为空时应恢复续跑');
  dispose();
});
