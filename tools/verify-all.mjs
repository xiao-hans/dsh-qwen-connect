/**
 * 全量离线验证入口。
 *
 * 用法：node tools/verify-all.mjs
 */

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const STEPS = [
  { name: '单元测试（test/unit/*.test.mjs）', args: ['--test', 'test/unit/*.test.mjs'] },
  { name: 'client.js 模块加载契约', args: ['tools/client-load-check.mjs'] },
  { name: 'host 入口可加载性', args: ['tools/host-load-check.mjs'] },
  { name: 'provider 注册行为契约', args: ['tools/apply-check.mjs'] },
  { name: '接缝失败诊断（无静默降级）', args: ['tools/seam-failure-check.mjs'] },
  { name: 'client.js SSR 与交互状态机自检', args: ['tools/client-render-check.mjs'] },
  { name: '性能预算与静态守卫', args: ['tools/perf-budget-check.mjs'] },
  { name: '上游契约漂移检测（静态）', args: ['tools/check-upstream-contract.mjs'] },
];

let failed = 0;

for (const step of STEPS) {
  process.stdout.write(`\n${'='.repeat(60)}\n▶ ${step.name}\n${'='.repeat(60)}\n`);
  const result = spawnSync(process.execPath, step.args, {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    failed += 1;
    process.stdout.write(`✖ 失败: ${step.name} (exit ${result.status})\n`);
  }
}

process.stdout.write(`\n${'='.repeat(60)}\n`);
if (failed > 0) {
  process.stdout.write(`汇总：${failed} 个步骤失败\n`);
  process.exit(1);
}
process.stdout.write(`汇总：${STEPS.length}/${STEPS.length} 全部通过\n`);
