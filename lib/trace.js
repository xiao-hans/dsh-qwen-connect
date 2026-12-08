/**
 * shim 诊断日志入口：把请求级时序交给异步环形日志汇（`lib/trace-sink.js`）。
 *
 * 为什么需要它：排查「长思考超时」时发现——DSH 的 ctx.logger 不落盘，
 * harness.log 里看不到我们 shim 的任何输出，等于**在黑暗里调试**。
 * 这份文件日志给出每次请求的完整时间线：
 *   进入 → 鉴权结果 → 响应头到达 → 首帧 → 流结束/失败（含原因）
 *
 * 本文件刻意保持「薄」：不做任何同步文件系统调用，也不自己拼记录。
 * 落盘策略、字段白名单、脱敏、轮转全部收敛在 trace-sink，
 * 否则两处实现必然漂移（旧实现在热路径上同步 append + 整包透传 data）。
 *
 * 路径可用 QWEN_CONNECT_TRACE_PATH 覆盖（测试必须覆盖，否则单测的故障注入
 * 会混进真实排障日志里）。本包固定写 dsh-qwen-connect-trace.log，pi 侧
 * 插件固定写 pi-qwenwork-trace.log：两边共用一个文件时，DSH 的活跃
 * 流量会在几十分钟内把 pi 侧的事故记录轮转出上限（2026-10-29 踩到）。
 *
 * 回滚开关：`QWEN_CONNECT_TRACE_MODE=legacy` 时恢复旧的同步写语义，
 * 保留一版供线上回退，后续版本删除（脱敏与白名单照旧生效）。
 */
import os from 'node:os';
import path from 'node:path';
import { createTraceSink, writeLegacyTrace } from './trace-sink.js';

/**
 * 当前诊断日志路径。每次调用时解析，测试可在运行中把写入重定向到
 * 项目内临时目录（QWEN_CONNECT_TRACE_PATH），避免污染真实排障日志。
 */
export function traceLogPath() {
  return (
    process.env.QWEN_CONNECT_TRACE_PATH ||
    path.join(os.tmpdir(), 'dsh-qwen-connect-trace.log')
  );
}

/** 当前生效的写入模式：`async`（默认）或 `legacy`（回滚）。 */
export function traceMode() {
  return process.env.QWEN_CONNECT_TRACE_MODE === 'legacy' ? 'legacy' : 'async';
}

/** 每个日志路径一个 sink；路径变化（测试隔离）时换新并释放旧的。 */
let sink = null;
let sinkPath = '';

function sinkFor(logPath) {
  if (sink !== null && sinkPath === logPath) return sink;
  if (sink !== null) {
    try {
      sink.dispose();
    } catch {
      /* 旧 sink 释放失败不影响新 sink */
    }
  }
  sink = createTraceSink({ path: logPath });
  sinkPath = logPath;
  return sink;
}

/** 追加一条诊断事件；失败静默（诊断工具绝不能反过来弄挂对话）。 */
export function trace(event, data = {}) {
  try {
    const logPath = traceLogPath();
    if (traceMode() === 'legacy') {
      writeLegacyTrace(logPath, event, data);
      return;
    }
    sinkFor(logPath).write(event, data);
  } catch {
    /* 诊断日志绝不影响主流程 */
  }
}

/** 当前内存环快照（最近 256 条，已脱敏）。供后续状态接口读取。 */
export function traceSnapshot() {
  try {
    return sinkFor(traceLogPath()).snapshot();
  } catch {
    return { events: [], dropped: 0 };
  }
}

/**
 * 把队列刷到磁盘（异步、不阻塞事件循环）。
 *
 * 为什么需要显式 flush：文件日志的既有契约是「客户端收到响应的那一刻，
 * 磁盘上已经能看到这次请求的完整时间线」。批量 flush 的 200ms 窗口会让
 * 收尾行滞后于响应，所以终止路径在回包前主动等一下队列排空。
 * beta 失败静默：诊断日志永远不参与请求成败。
 */
export async function flushTrace() {
  try {
    await sinkFor(traceLogPath()).flush();
  } catch {
    /* 刷盘失败不影响响应 */
  }
}

/** 释放 sink：移除 exit 监听并尽力刷盘。插件卸载时调用。 */
export function disposeTrace() {
  if (sink === null) return;
  try {
    sink.dispose();
  } catch {
    /* 释放失败不影响卸载 */
  }
  sink = null;
  sinkPath = '';
}
