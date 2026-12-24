/**
 * 打包 dsh-qwen-connect 为可移植的发布包。
 *
 * 产物：`dist/dsh-qwen-connect-<version>.zip` + 同目录的解包版 `dist/dsh-qwen-connect/`
 *
 * 打包原则：
 *   - 只含运行必需文件（lib/、cordis.patch.yml、package.json、README、LICENSE）
 *   - WASM 二进制（research/wasm.bin 与 research/qoder-wasm-glue.mjs）是**运行依赖**，
 *     必须一并打包 —— 它们虽在 research/ 下，但 signer-session.js 会加载它们
 *   - 排除 test/、tests/、docs/、tools/、research/ 的其余部分（开发期产物）
 *
 * 用法：
 *   node tools/package-plugin.mjs              # 打包
 *   node tools/package-plugin.mjs --out <dir>  # 指定输出目录
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const require = createRequire(import.meta.url);

/** 读取插件 package.json。 */
function readPluginManifest() {
  return JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
}

/**
 * 计算需要打包的文件清单（相对 PLUGIN_ROOT 的 POSIX 路径）。
 *
 * 运行必需：
 *   - lib/**                       全部模块
 *   - cordis.patch.yml             loader 条目声明
 *   - package.json                 dsh.bundle / dsh.client 元数据
 *   - README.md                    安装说明
 *   - research/wasm.bin            签名 WASM（运行期加载）
 *   - research/qoder-wasm-glue.mjs glue 代码（运行期动态 import）
 */
function collectFiles() {
  const out = [];
  const addIfFile = (rel) => {
    const abs = path.join(PLUGIN_ROOT, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) out.push(rel);
  };

  // lib/ 全量
  const libDir = path.join(PLUGIN_ROOT, 'lib');
  if (fs.existsSync(libDir)) {
    for (const name of fs.readdirSync(libDir)) {
      if (name.endsWith('.js')) out.push(`lib/${name}`);
    }
  }

  // 顶层必需文件
  for (const name of ['cordis.patch.yml', 'package.json', 'README.md', 'LICENSE', 'icon.svg']) {
    addIfFile(name);
  }

  // 本地化元数据
  addIfFile('locale/zh.json');
  addIfFile('locale/en.json');

  // WASM 运行依赖
  addIfFile('research/wasm.bin');
  addIfFile('research/qoder-wasm-glue.mjs');

  // 注入器：新机器上需要它来完成 DSH 接线，必须随包分发
  addIfFile('tools/install-to-dsh.mjs');
  // profile 自动探测：安装器依赖它适配不同 DSH 版本（Desktop / CLI / 自定义）
  addIfFile('tools/detect-dsh.mjs');
  // 渲染自检：无浏览器也能验证卡片组件不崩、数据渲染正确
  addIfFile('tools/client-render-check.mjs');
  // 模型显示预览：确认倍率/标记映射到选择器的效果
  addIfFile('tools/models-preview.mjs');

  // 详情页与排障文档：新机器上遇到问题的第一手参考
  addIfFile('docs/DETAIL.md');
  addIfFile('docs/已知上游边界.md');
  // 多版本安装说明
  addIfFile('安装说明.md');

  return out.sort();
}
/** 递归统计目录大小与文件数。 */
function dirStats(dir) {
  let files = 0;
  let bytes = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = dirStats(abs);
      files += sub.files;
      bytes += sub.bytes;
    } else {
      files += 1;
      bytes += fs.statSync(abs).size;
    }
  }
  return { files, bytes };
}

/** 生成发布用的 package.json（去掉开发期字段，补上 files/engines）。 */
function buildPublishManifest(manifest, files) {
  const published = { ...manifest };
  // files 字段：让 npm pack / 人工核对都知道发布内容
  const dirs = new Set();
  for (const rel of files) dirs.add(rel.includes('/') ? `${rel.split('/')[0]}/` : rel);
  published.files = [...dirs].sort();
  // 本地插件不发布到 registry，保持 private 以免误发
  published.private = true;
  // 去掉只对开发有意义的脚本
  if (published.scripts !== undefined) {
    const keep = {};
    for (const [k, v] of Object.entries(published.scripts)) {
      if (k.startsWith('test') || k.startsWith('probe')) continue;
      keep[k] = v;
    }
    if (Object.keys(keep).length > 0) published.scripts = keep;
    else delete published.scripts;
  }
  return published;
}

function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outRoot = outIdx >= 0 && args[outIdx + 1] ? path.resolve(args[outIdx + 1]) : path.join(PLUGIN_ROOT, 'dist');

  const manifest = readPluginManifest();
  const files = collectFiles();
  const pkgName = manifest.name;
  const version = manifest.version;
  const stageDir = path.join(outRoot, pkgName);

  console.log(`打包 ${pkgName}@${version}`);
  console.log(`  源目录: ${PLUGIN_ROOT}`);
  console.log(`  输出:   ${outRoot}`);
  console.log('');

  // 1) 清空并重建 stage 目录
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  // 2) 复制文件
  for (const rel of files) {
    const src = path.join(PLUGIN_ROOT, rel);
    const dst = path.join(stageDir, rel.split('/').join(path.sep));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }

  // 3) 写入发布版 package.json
  const publishManifest = buildPublishManifest(manifest, files);
  fs.writeFileSync(path.join(stageDir, 'package.json'), `${JSON.stringify(publishManifest, null, 2)}\n`, 'utf8');

  const stats = dirStats(stageDir);
  console.log(`✅ 已生成 ${path.relative(PLUGIN_ROOT, stageDir)}/`);
  console.log(`   文件 ${stats.files} 个，合计 ${(stats.bytes / 1024).toFixed(1)} KB`);
  console.log('');

  // 4) 打印清单分组
  const groups = new Map();
  for (const rel of files) {
    const key = rel.includes('/') ? `${rel.split('/')[0]}/` : '(根)';
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  console.log('   内容分组：');
  for (const [key, count] of [...groups.entries()].sort()) {
    console.log(`     ${key.padEnd(24)} ${count} 个文件`);
  }
  console.log('');
  console.log('   运行依赖（务必随包分发）：');
  console.log('     research/wasm.bin            签名 WASM');
  console.log('     research/qoder-wasm-glue.mjs glue 代码');
  console.log('');

  // 5) 生成 zip（供拷到别的电脑）
  //
  // 用系统自带的 tar（Windows 10+ 内置 bsdtar）而非引入 zip 依赖：
  // 插件本身零运行时依赖，打包工具也不该为一个 zip 引入第三方包。
  const zipName = `${pkgName}-${version}.zip`;
  const zipPath = path.join(outRoot, zipName);
  fs.rmSync(zipPath, { force: true });
  let zipped = false;
  try {
    // tar 打包必须用相对路径且 cwd 在 outRoot，否则压缩包内会带完整绝对路径。
    // ⚠️ 成员名必须显式加 './' 前缀：pkgName 是 scoped 包名（@xiao-hans/...），
    //    bsdtar 会把开头的 '@' 当成特殊前缀吃掉，报
    //    "tar: Failed to open 'xiao-hans/dsh-qwen-connect'" 并退出码 1；
    //    更糟的是它失败前已经写出 22 字节的空 zip（只有 EOCD），
    //    留着就是「看着能装、实际是空包」的陷阱 → catch 分支里一并删掉。
    //    2026-11-17 打 0.2.5 包时正是这条静默失败。
    // ⚠️ `-f` 也必须用**相对文件名**：cwd 已在 outRoot，而传绝对路径
    //    （`D:\DSH workspace\...`）会被 bsdtar 当成 `host:path` 远程语法（盘符
    //    冒号），报 "Cannot connect to D: resolve failed" 类错误。2026-11-18
    //    打 0.2.7 包时实测：改相对名后同一命令立即成功。
    execFileSync('tar', ['-a', '-c', '-f', zipName, './' + pkgName], {
      cwd: outRoot,
      stdio: 'pipe',
      timeout: 120000,
    });
    zipped = fs.existsSync(zipPath);
  } catch (e) {
    // 没有 tar（极老的 Windows）时降级：只留解包目录，并明确告知
    console.log(`   ⚠️ 未能生成 zip（${String(e.message).split('\n')[0].slice(0, 60)}）`);
    fs.rmSync(zipPath, { force: true });
  }
  if (zipped) {
    // 清理同目录下旧版本的历史 zip 残留（如 dsh-qwen-connect-0.2.9.zip）
    const zipDir = path.dirname(zipPath);
    const currentZipBase = path.basename(zipPath);
    const pkgBase = path.basename(pkgName);
    for (const entry of fs.readdirSync(zipDir, { withFileTypes: true })) {
      if (
        entry.isFile() &&
        entry.name !== currentZipBase &&
        entry.name.startsWith(`${pkgBase}-`) &&
        entry.name.endsWith('.zip')
      ) {
        fs.rmSync(path.join(zipDir, entry.name), { force: true });
      }
    }
    const kb = (fs.statSync(zipPath).size / 1024).toFixed(1);
    console.log(`✅ 已生成 ${path.relative(PLUGIN_ROOT, zipPath)}（${kb} KB）`);
    console.log('');
  }

  console.log('下一步（发布）：');
  console.log('  npm publish --registry https://registry.npmjs.org');
  console.log('');
  console.log('本机调试接线（改源码即时生效）：');
  console.log(`  node tools/install-to-dsh.mjs --source "${stageDir}"`);
  console.log('');
  console.log('别的电脑安装：');
  console.log('  cd <DSH profile 目录> && pnpm add @xiao-hans/dsh-qwen-connect');
  console.log('  详见包内「安装说明.md」');
}

main();
