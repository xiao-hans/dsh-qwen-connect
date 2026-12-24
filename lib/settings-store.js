/**
 * 插件自持的设置存储（模型开关 / 默认模型）。
 *
 * 为什么不走宿主的 `installSection` 写回：宿主的一次 profile patch 写入会
 * 重新协调整个 loader 树并热重载插件 fiber——**每点一下开关就重载一次插件**
 * 不是可接受的交互。本插件的可见状态只有一个模型目录与
 * 偏好字段，自持文件是更小、更可控的方案。
 *
 * 边界（与本项目一贯原则对齐）：
 *  - **只存非敏感字段**：`defaultModel`、`disabledModels`、记账用的 `__writes`。
 *    凭证永远不落盘（见 lib/credentials-seam.js 的约定），本模块与凭证无关。
 *  - **绝不抛异常**：读失败退化成内存默认值，写失败只记录一次 warning，
 *    apply() 红线是不抛（lib/index.js）。
 *  - 原子写：先写 `<path>.tmp` 再 rename，避免半截 JSON 让下次启动读不到。
 *
 * 路径解析优先级：
 *  1. `QWEN_CONNECT_DATA_DIR`（测试与非常规安装的最高优先钩子）
 *  2. 从本模块位置向上找 profile 目录（含 `cordis.yml` 的那层）——设置随
 *     profile 走，不同 profile 可以有不同的模型开关。
 *  3. 兜底 `<DSH home>/.dsh-qwen-connect`（`DSH_HOME` 或 `~/.dsh`）。
 *
 * @module dsh-qwen-connect/settings-store
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { SITE_CN, normalizeSiteId } from './sites.js';

/** 独立设置目录名（位于 `~/.dsh/profiles/<profile>/` 下）。 */
const DATA_DIR_NAME = '.dsh-qwen-connect';
const SETTINGS_FILE_NAME = 'settings.json';
/** 宿主 profile 的判据文件（仓库自身只有 cordis.patch.yml，不是 profile）。 */
const PROFILE_MARKER = 'cordis.yml';
/** 从模块位置向上找 profile 的层数上限（node_modules/@scope/pkg/lib → 4 层）。 */
const MAX_WALK_UP = 8;
/** 记账字段：卡片写过多少次，用于区分「种子」与「用户实时编辑」。 */
const WRITE_MARK = '__writes';

/** 已解析的数据目录（缓存一次；env 变更后由 resetSettingsStore 清空）。 */
let cachedDir = null;
/** 写失败只 warning 一次，避免每次开关都在日志里刷同一条。 */
let warnedWriteFailure = false;
/** 原子写临时文件序号，避免同进程并发写踩踏同一个 .tmp。 */
let tmpSeq = 0;

function dshHome() {
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== '') {
    return process.env.DSH_HOME.trim();
  }
  return path.join(os.homedir(), '.dsh');
}

/**
 * 本插件的数据目录。**不创建**——创建留到真正要写的时候，
 * 只读探测（单测、状态路由）不该有副作用。
 *
 * @returns {{ dir: string, source: 'env' | 'profile' | 'home' }}
 */
export function settingsDir() {
  if (cachedDir !== null) return cachedDir;

  const override = process.env.QWEN_CONNECT_DATA_DIR;
  if (typeof override === 'string' && override.trim() !== '') {
    cachedDir = { dir: path.resolve(override.trim()), source: 'env' };
    return cachedDir;
  }

  // 从模块位置向上找 profile 目录。注意用 import.meta.url 而非 process.cwd()：
  // DSH 的工作目录与 profile 无必然关系。
  let current = path.dirname(path.resolve(import.meta.filename));
  for (let depth = 0; depth < MAX_WALK_UP; depth += 1) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
    try {
      if (fs.existsSync(path.join(current, PROFILE_MARKER))) {
        cachedDir = { dir: path.join(current, DATA_DIR_NAME), source: 'profile' };
        return cachedDir;
      }
    } catch {
      break;
    }
  }

  cachedDir = { dir: path.join(dshHome(), DATA_DIR_NAME), source: 'home' };
  return cachedDir;
}

/** 设置文件绝对路径。 */
export function settingsFilePath() {
  return path.join(settingsDir().dir, SETTINGS_FILE_NAME);
}

/**
 * 读设置文件。缺失/损坏一律返回 `undefined`——**不猜、不造默认值**。
 *
 * @returns {{ defaultModel?: string, disabledModels?: string[] } | undefined}
 */
export function readSettings() {
  try {
    const file = settingsFilePath();
    if (!fs.existsSync(file)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

/** 内存里的用户层（读盘一次后常驻；写时同步更新）。 */
let userLayer = null;

/** 取用户层（首次调用读盘）。返回值只供本模块内部使用。 */
function layer() {
  if (userLayer === null) {
    const stored = readSettings();
    userLayer = stored !== undefined && stored !== null ? { ...stored } : {};
  }
  return userLayer;
}

function normalizeDisabledList(raw) {
  return Array.isArray(raw)
    ? [...new Set(raw.filter((k) => typeof k === 'string' && k !== ''))]
    : [];
}

function normalizeDefaultModel(raw) {
  return typeof raw === 'string' && raw !== '' ? raw : null;
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeSite(values, siteId = SITE_CN) {
  const id = normalizeSiteId(siteId);
  const disabledBySite = isPlainRecord(values.disabledModelsBySite)
    ? values.disabledModelsBySite
    : undefined;
  const defaultBySite = isPlainRecord(values.defaultModelBySite)
    ? values.defaultModelBySite
    : undefined;

  const hasSiteDisabled = disabledBySite !== undefined && Array.isArray(disabledBySite[id]);
  const hasSiteDefault = defaultBySite !== undefined && Object.prototype.hasOwnProperty.call(defaultBySite, id);

  const disabled = hasSiteDisabled
    ? normalizeDisabledList(disabledBySite[id])
    : id === SITE_CN
      ? normalizeDisabledList(values.disabledModels)
      : [];
  const defaultModel = hasSiteDefault
    ? normalizeDefaultModel(defaultBySite[id])
    : id === SITE_CN
      ? normalizeDefaultModel(values.defaultModel)
      : null;

  const stallGuard = normalizeStallGuard(values.stallGuard);
  return {
    disabled,
    defaultModel,
    ...(stallGuard === undefined ? {} : { stallGuard }),
  };
}

/** 归一化用户层里的偏好字段（外部改过文件也不崩）。 */
function normalize(values) {
  return normalizeSite(values, SITE_CN);
}

function writeSettingsLayer(current) {
  let tmp = '';
  try {
    const file = settingsFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return { persisted: true };
  } catch (error) {
    if (tmp !== '') {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* 清理失败不遮掉原始写盘错误 */
      }
    }
    return {
      persisted: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function applySitePatch(current, siteId, patch = {}) {
  const id = normalizeSiteId(siteId);
  if ('defaultModel' in patch) {
    const value = normalizeDefaultModel(patch.defaultModel);
    if (!isPlainRecord(current.defaultModelBySite)) current.defaultModelBySite = {};
    if (value !== null) current.defaultModelBySite[id] = value;
    else delete current.defaultModelBySite[id];
    if (id === SITE_CN) {
      if (value !== null) current.defaultModel = value;
      else delete current.defaultModel;
    }
  }
  if (Array.isArray(patch.disabledModels)) {
    const list = normalizeDisabledList(patch.disabledModels);
    if (!isPlainRecord(current.disabledModelsBySite)) current.disabledModelsBySite = {};
    current.disabledModelsBySite[id] = list;
    if (id === SITE_CN) {
      current.disabledModels = [...list];
    }
  }
  if ('stallGuard' in patch) {
    const value = normalizeStallGuard(patch.stallGuard);
    if (value === undefined) delete current.stallGuard;
    else current.stallGuard = value;
  }
  current[WRITE_MARK] = (typeof current[WRITE_MARK] === 'number' ? current[WRITE_MARK] : 0) + 1;
}

/**
 * 归一化守卫开关。只有三种合法形态，其余一律当作「没配过」（返回 undefined，
 * 由调用方按默认开启处理）：
 *  - `true` / `false`
 *  - `{ enabled?: boolean, maxContinues?: 非负整数 }`
 *
 * @param {unknown} raw
 * @returns {boolean | { enabled: boolean, maxContinues?: number } | undefined}
 */
export function normalizeStallGuard(raw) {
  if (raw === true || raw === false) return raw;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const enabled = raw.enabled !== false;
  const maxContinues =
    Number.isInteger(raw.maxContinues) && raw.maxContinues >= 0 ? raw.maxContinues : undefined;
  return { enabled, ...(maxContinues === undefined ? {} : { maxContinues }) };
}

/**
 * 当前生效的模型偏好（供 apply() 注入 models.js）。永不抛。
 *
 * @returns {{ disabled: string[], defaultModel: string | null }}
 */
export function loadModelPreferences() {
  return normalize(layer());
}

/**
 * 读取指定站点是否暂停复用本机桌面 App 登录态。永不抛。
 *
 * @param {string} [siteId='cn']
 * @returns {boolean}
 */
export function isDesktopReusePaused(siteId = SITE_CN) {
  const id = normalizeSiteId(siteId);
  const current = layer();
  return isPlainRecord(current.desktopReusePaused) && current.desktopReusePaused[id] === true;
}

/**
 * 设置并落盘指定站点「暂停复用本机桌面 App 登录态」。永不抛。
 *
 * @param {string} siteId
 * @param {boolean} paused
 * @returns {{ paused: boolean, persisted: boolean, error?: string }}
 */
export function setDesktopReusePaused(siteId, paused) {
  const id = normalizeSiteId(siteId);
  const value = Boolean(paused);
  const current = layer();
  if (!isPlainRecord(current.desktopReusePaused)) current.desktopReusePaused = {};
  current.desktopReusePaused[id] = value;
  current[WRITE_MARK] = (typeof current[WRITE_MARK] === 'number' ? current[WRITE_MARK] : 0) + 1;
  const write = writeSettingsLayer(current);
  return {
    paused: value,
    persisted: write.persisted,
    ...(write.error === undefined ? {} : { error: write.error }),
  };
}

/**
 * 读取指定站点的模型偏好（与旧顶层 cn 字段双向兼容）。永不抛。
 *
 * @param {string} [siteId='cn']
 * @returns {{ disabled: string[], defaultModel: string | null }}
 */
export function loadSiteModelPreferences(siteId = SITE_CN) {
  return normalizeSite(layer(), siteId);
}

/**
 * 落盘指定站点的模型偏好（cn 与顶层字段双向同步；intl 独立隔离）。永不抛。
 *
 * @param {string} siteId
 * @param {{ defaultModel?: string | null, disabledModels?: string[], stallGuard?: unknown }} [patch]
 * @returns {{ values: { disabled: string[], defaultModel: string | null }, persisted: boolean, error?: string }}
 */
export function saveSiteModelPreferences(siteId, patch = {}) {
  const current = layer();
  applySitePatch(current, siteId, patch);
  const write = writeSettingsLayer(current);
  return {
    values: normalizeSite(current, siteId),
    persisted: write.persisted,
    ...(write.error === undefined ? {} : { error: write.error }),
  };
}

/**
 * 落盘一次偏好变更，并返回写盘后的值。
 *
 * ⚠️ 先改内存再写盘：写盘失败时内存仍然生效（本次会话可用），
 * 只是重启后丢失——比「写失败导致开关点了没反应」更接近可用。
 * 失败原因由调用方通过 logger 报出（见返回值 `error`）。
 *
 * @param {{ defaultModel?: string | null, disabledModels?: string[] }} patch
 *        字段缺省表示不动；`defaultModel: null` 表示清除选择。
 * @returns {{ values: { defaultModel: string | null, disabledModels: string[] }, persisted: boolean, error?: string }}
 */
export function saveModelPreferences(patch = {}) {
  return saveSiteModelPreferences(SITE_CN, patch);
}

/**
 * 一次偏好变更：写盘 + 同步进 models.js 的生效偏好。
 *
 * 把「落盘」与「生效」绑成一个动作，杜绝两处状态漂移（写了盘但目录没变，
 * 或目录变了但盘上还是旧值——后者表现为重启后设置回滚）。
 *
 * @param {{ defaultModel?: string | null, disabledModels?: string[] }} patch
 * @param {{ apply: (prefs: { disabled: string[], defaultModel: string|null }) => unknown, logger?: any }} deps
 * @returns {{ values: object, persisted: boolean, error?: string }}
 */
export function updateModelPreferences(patch, deps) {
  const saved = saveModelPreferences(patch);
  deps.apply(saved.values);
  if (!saved.persisted && !warnedWriteFailure) {
    warnedWriteFailure = true;
    deps.logger?.warn?.(
      'dsh-qwen-connect: model settings could not be written to disk; changes apply to this session only',
      saved.error,
    );
  }
  return saved;
}

/** 测试钩子：清空内存层与目录缓存（与 resetCatalog() 同惯例）。 */
export function resetSettingsStore() {
  userLayer = null;
  cachedDir = null;
  warnedWriteFailure = false;
}

const CATALOG_CACHE_VERSION = 1;

function catalogCacheFilePath(siteId) {
  const id = normalizeSiteId(siteId);
  return path.join(settingsDir().dir, `catalog-${id}.json`);
}

/**
 * 读取站点级模型目录磁盘缓存（纯非敏感模型元数据，绝不存凭据）。
 * 供 DSH 冷启动秒级水合模型选择器，随后由后台 SWR 刷新对齐上游。永不抛。
 *
 * @param {string} [siteId]
 * @returns {{ models: object[], subtaskRouting: Record<string, string>, fetchedAt: number | null } | null}
 */
export function loadSiteCatalogCache(siteId = SITE_CN) {
  try {
    const file = catalogCacheFilePath(siteId);
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      !isPlainRecord(parsed) ||
      parsed.version !== CATALOG_CACHE_VERSION ||
      !Array.isArray(parsed.models) ||
      parsed.models.length === 0
    ) {
      return null;
    }
    const fetchedAt =
      typeof parsed.fetchedAt === 'number' && Number.isFinite(parsed.fetchedAt)
        ? parsed.fetchedAt
        : null;
    const subtaskRouting = isPlainRecord(parsed.subtaskRouting) ? { ...parsed.subtaskRouting } : {};
    return {
      models: parsed.models.filter((item) => isPlainRecord(item) && typeof item.id === 'string' && item.id !== ''),
      subtaskRouting,
      fetchedAt,
    };
  } catch {
    return null;
  }
}

/**
 * 原子写入站点级模型目录缓存。失败静默返回 false，不影响主链路。
 *
 * @param {string} siteId
 * @param {{ models?: object[], subtaskRouting?: Record<string, string>, fetchedAt?: number | null }} snapshot
 * @returns {boolean}
 */
export function saveSiteCatalogCache(siteId, snapshot) {
  if (!isPlainRecord(snapshot) || !Array.isArray(snapshot.models) || snapshot.models.length === 0) {
    return false;
  }
  let tmp = '';
  try {
    const file = catalogCacheFilePath(siteId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = {
      version: CATALOG_CACHE_VERSION,
      siteId: normalizeSiteId(siteId),
      fetchedAt:
        typeof snapshot.fetchedAt === 'number' && Number.isFinite(snapshot.fetchedAt)
          ? snapshot.fetchedAt
          : Date.now(),
      models: snapshot.models,
      subtaskRouting: isPlainRecord(snapshot.subtaskRouting) ? snapshot.subtaskRouting : {},
    };
    tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    if (tmp !== '') {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
    }
    return false;
  }
}

/**
 * 清除站点级模型目录缓存（退出登录 / 身份重置时调用）。永不抛。
 *
 * @param {string} [siteId]
 */
export function clearSiteCatalogCache(siteId = SITE_CN) {
  try {
    fs.rmSync(catalogCacheFilePath(siteId), { force: true });
  } catch {
    /* ignore */
  }
}

