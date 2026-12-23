import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { updateCommunityDicts } from './community_dicts.mjs';
import { resolveDataDir, sha256File } from './safety.mjs';

export const DEFAULT_RELEASE_REPO = 'moprodna/antigravity-zh-patch';
export const DEFAULT_RELEASE_ASSET = 'antigravity-zh-patch-win.zip';
export const DEFAULT_COOLDOWN_HOURS = 24;

const MAX_ZIP_BYTES = 10 * 1024 * 1024;
const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const ALLOWED_ZIP_DICT_RE = /^dicts\/([A-Za-z0-9._-]+\.json)$/;
const TOOL_FILE_RE = /^(?:cli\.mjs|[^/]+\.bat|(?:lib|runtime)\/[^/]+)$/;
const SAFE_TAG_RE = /^[A-Za-z0-9._-]+$/;

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const text = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

const bundledVersion = readJsonSafe(new URL('../package.json', import.meta.url), {}).version;
const communityFiles = ['00_community_zh.json', 'regex_rules.json'];

// 本项目的发布标签为 vX.Y.Z，不能按字符串比较 1.0.10 和 1.0.9。
export function isOlder(left, right) {
  const parse = (tag) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag)?.slice(1).map(Number);
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return false;
  const i = a.findIndex((n, index) => n !== b[index]);
  return i !== -1 && a[i] < b[i];
}

export function protectedDicts(dataDir) {
  const state = readJsonSafe(path.join(dataDir, 'release_sync_state.json'), {});
  const config = readJsonSafe(path.join(dataDir, 'config.json'), {});
  // 合并过扩展来源的词库由后续 Release 同步负责更新，升级补丁时不能用随包词库冲掉
  const files = new Set(state?.manualCommunity || config?.autoUpdateIncludeAllSources === true ? communityFiles : []);
  if (state?.appliedTag && !isOlder(state.appliedTag, bundledVersion) && Array.isArray(state.updatedFiles)) {
    for (const name of state.updatedFiles) files.add(name);
  }
  return files;
}

// 手动拉取的上游词库不是损坏的 Release 文件。下次发布新版本时再跟随更新。
export function rememberCommunityUpdate(dataDir) {
  const statePath = path.join(dataDir, 'release_sync_state.json');
  const state = readJsonSafe(statePath, {}) || {};
  const hashes = { ...state.hashes };
  for (const name of communityFiles) hashes[name] = sha256File(path.join(dataDir, 'dicts', name));
  const manualCommunity = isOlder(bundledVersion, state.appliedTag) ? state.appliedTag : bundledVersion;
  writeAtomicUtf8(statePath, JSON.stringify({ ...state, hashes, manualCommunity }, null, 2) + '\n');
}

function releaseFilesIntact(state, dictsDir) {
  if (!Array.isArray(state.updatedFiles) || !state.updatedFiles.length) return false;
  return state.updatedFiles.every((name) => {
    if (typeof name !== 'string' || !ALLOWED_ZIP_DICT_RE.test(`dicts/${name}`) || !state.hashes?.[name]) return false;
    const dest = path.join(dictsDir, name);
    return fs.existsSync(dest) && fs.statSync(dest).isFile() && sha256File(dest) === state.hashes[name];
  });
}

function validateDictPayload(fileName, rawText) {
  const cleanText = rawText.replace(/^\uFEFF/, '');
  const parsed = JSON.parse(cleanText);

  if (fileName === 'regex_rules.json') {
    if (!Array.isArray(parsed)) {
      throw new Error('Release 包内 regex_rules.json 必须为数组');
    }
    const rules = [];
    for (const r of parsed) {
      if (!r || typeof r !== 'object' || typeof r.pattern !== 'string' || typeof r.replace !== 'string') {
        throw new Error('Release 包内 regex_rules.json 存在格式无效条目');
      }
      if (!r.pattern.startsWith('^') || !r.pattern.endsWith('$')) {
        throw new Error(`Release 包内存在未严格首尾锚定的正则：${r.pattern}`);
      }
      const flags = typeof r.flags === 'string' ? r.flags.trim() : '';
      new RegExp(r.pattern, flags);
      const item = { pattern: r.pattern, replace: r.replace };
      if (flags) item.flags = flags;
      rules.push(item);
    }
    return JSON.stringify(rules, null, 2) + '\n';
  }

  if (fileName === 'menus_tray.json') {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Release 包内 menus_tray.json 格式无效');
    }
    const safeExact = Object.create(null);
    if (parsed.exact && typeof parsed.exact === 'object' && !Array.isArray(parsed.exact)) {
      for (const [k, v] of Object.entries(parsed.exact)) {
        if (UNSAFE_KEYS.has(k)) {
          throw new Error(`Release 包内 menus_tray.json 包含非法键：${k}`);
        }
        if (typeof v === 'string') {
          safeExact[k] = v;
        }
      }
    }
    const safeRules = [];
    if (Array.isArray(parsed.regexRules)) {
      for (const r of parsed.regexRules) {
        if (!r || typeof r.pattern !== 'string' || typeof r.replace !== 'string') continue;
        new RegExp(r.pattern, typeof r.flags === 'string' ? r.flags : '');
        const rule = { pattern: r.pattern, replace: r.replace };
        if (typeof r.flags === 'string' && r.flags) rule.flags = r.flags;
        safeRules.push(rule);
      }
    }
    return JSON.stringify({ exact: safeExact, regexRules: safeRules }, null, 2) + '\n';
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Release 包内词典 ${fileName} 必须为扁平 JSON 对象`);
  }
  const safeMap = Object.create(null);
  for (const [k, v] of Object.entries(parsed)) {
    if (UNSAFE_KEYS.has(k)) {
      throw new Error(`Release 包内词典 ${fileName} 包含非法键：${k}`);
    }
    if (typeof v !== 'string') {
      throw new Error(`Release 包内词典 ${fileName} 存在非字符串值：${k}`);
    }
    safeMap[k] = v;
  }
  return JSON.stringify(safeMap, null, 2) + '\n';
}

/**
 * 在内存中解析 ZIP 归档的 Central Directory，只解压 accept 选中的条目，并检查加密、大小和偏移。
 */
function readZipEntries(zipBuf, accept) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw new Error('无效的 ZIP 缓冲区');
  }

  const minOffset = Math.max(0, zipBuf.length - 65557);
  let eocdPos = -1;
  for (let pos = zipBuf.length - 22; pos >= minOffset; pos--) {
    if (zipBuf.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = zipBuf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === zipBuf.length) {
        eocdPos = pos;
        break;
      }
    }
  }
  if (eocdPos === -1) {
    throw new Error('未找到有效的 ZIP EOCD 结束记录');
  }

  const totalEntries = zipBuf.readUInt16LE(eocdPos + 10);
  const cdSize = zipBuf.readUInt32LE(eocdPos + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdPos + 16);
  if (cdOffset + cdSize > eocdPos) {
    throw new Error('ZIP Central Directory 偏移越界');
  }

  const files = new Map();
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > zipBuf.length || zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('ZIP Central Directory 条目损坏');
    }
    const flags = zipBuf.readUInt16LE(cursor + 8);
    const method = zipBuf.readUInt16LE(cursor + 10);
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(cursor + 42);

    const normName = zipBuf
      .subarray(cursor + 46, cursor + 46 + nameLen)
      .toString('utf8')
      .replace(/\\/g, '/');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (!accept(normName)) continue;
    if ((flags & 1) !== 0) {
      throw new Error(`Release ZIP 条目已加密，无法解析：${normName}`);
    }
    if (uncompSize > MAX_ENTRY_BYTES) {
      throw new Error(`Release ZIP 条目超出大小限制：${normName}`);
    }
    if (localHeaderOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`ZIP Local File Header 损坏：${normName}`);
    }
    const lfNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lfExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfNameLen + lfExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBuf.length) {
      throw new Error(`ZIP 条目数据越界：${normName}`);
    }

    const compSlice = zipBuf.subarray(dataStart, dataEnd);
    let rawBuf;
    if (method === 0) {
      rawBuf = compSlice;
    } else if (method === 8) {
      rawBuf = zlib.inflateRawSync(compSlice, { maxOutputLength: MAX_ENTRY_BYTES });
    } else {
      throw new Error(`不支持的 ZIP 压缩方式 method=${method}：${normName}`);
    }

    files.set(normName, rawBuf);
  }

  return files;
}

/**
 * 仅提取 dicts/*.json（跳过 custom.json 与 config.json），并做结构校验。
 * @param {Buffer} zipBuf
 */
export function extractDictsFromZipBuffer(zipBuf) {
  const dictName = (name) => {
    const fileName = ALLOWED_ZIP_DICT_RE.exec(name)?.[1];
    return fileName && !/^(custom|config)\.json$/i.test(fileName) && !UNSAFE_KEYS.has(fileName) ? fileName : null;
  };
  const files = Object.create(null);
  for (const [name, data] of readZipEntries(zipBuf, (n) => dictName(n) !== null)) {
    files[dictName(name)] = validateDictPayload(dictName(name), data.toString('utf8'));
  }
  if (Object.keys(files).length === 0) {
    throw new Error('Release 压缩包中未包含有效词典文件');
  }
  return files;
}

/** 计算工具脚本的指纹，忽略词典、文档、版本号和换行符差异。 */
function toolFingerprint(files) {
  const hash = crypto.createHash('sha256');
  for (const name of [...files.keys()].sort()) {
    hash.update(`${name}\0${files.get(name).toString('utf8').replace(/\r\n/g, '\n')}\0`);
  }
  return hash.digest('hex');
}

function readLocalToolFiles() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const names = ['', 'lib/', 'runtime/'].flatMap((dir) => fs.readdirSync(path.join(root, dir)).map((name) => dir + name));
  return new Map(names.filter((name) => TOOL_FILE_RE.test(name)).map((name) => [name, fs.readFileSync(path.join(root, name))]));
}

/** 只更新词库的自动发版不算工具新版；脚本内容有变化时才返回新版标签。 */
function detectToolUpdate(zipBuf, tag) {
  if (!isOlder(bundledVersion, tag)) return null;
  try {
    const remote = readZipEntries(zipBuf, (name) => TOOL_FILE_RE.test(name));
    return toolFingerprint(remote) === toolFingerprint(readLocalToolFiles()) ? null : tag;
  } catch {
    return null;
  }
}

/** 读取上次同步时发现的工具新版，不联网。 */
export function readToolUpdate(dataDir, toolVersion) {
  const tag = readJsonSafe(path.join(dataDir, 'release_sync_state.json'), {})?.toolUpdate;
  return typeof tag === 'string' && isOlder(toolVersion, tag) ? tag : null;
}

/**
 * 解析 GitHub Releases 最新版本标签，优先通过 releases/latest 重定向避免匿名 API 配额限制。
 * @param {{ repo?: string, baseUrl?: string, apiBaseUrl?: string }} [opts]
 */
export async function resolveLatestReleaseTag(opts = {}) {
  const repo = opts.repo || DEFAULT_RELEASE_REPO;
  const baseUrl = String(opts.baseUrl || 'https://github.com').replace(/\/+$/, '');
  const apiBaseUrl = String(opts.apiBaseUrl || 'https://api.github.com').replace(/\/+$/, '');

  try {
    const resp = await fetch(`${baseUrl}/${repo}/releases/latest`, {
      method: 'HEAD',
      redirect: 'follow',
      headers: { 'User-Agent': 'antigravity-zh-patch' },
      signal: AbortSignal.timeout(10000),
    });
    if (resp.ok && resp.url) {
      const m = /\/releases\/tag\/([^/?#]+)$/.exec(resp.url);
      if (m) {
        const tag = decodeURIComponent(m[1]);
        if (SAFE_TAG_RE.test(tag)) {
          return tag;
        }
      }
    }
  } catch {
    // 忽略 HEAD 探测失败，回退 REST API
  }

  const apiResp = await fetch(`${apiBaseUrl}/repos/${repo}/releases/latest`, {
    headers: {
      'User-Agent': 'antigravity-zh-patch',
      Accept: 'application/vnd.github+json',
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!apiResp.ok) {
    throw new Error(`查询最新 Release 版本失败：HTTP ${apiResp.status}`);
  }
  const data = await apiResp.json();
  const tag = data && typeof data.tag_name === 'string' ? data.tag_name.trim() : '';
  if (!tag || !SAFE_TAG_RE.test(tag)) {
    throw new Error(`最新 Release 标签格式无效：${tag || '(空)'}`);
  }
  return tag;
}

/**
 * 检查是否应当执行 Release 词库检查（读取 config.json 与 24 小时冷却状态）。
 * @param {{ dataDir?: string, cooldownHours?: number, force?: boolean }} [opts]
 */
export function shouldCheckReleaseSync(opts = {}) {
  const dataDir = resolveDataDir(opts.dataDir);
  const configPath = path.join(dataDir, 'config.json');
  const statePath = path.join(dataDir, 'release_sync_state.json');
  const config = readJsonSafe(configPath, {});
  const state = readJsonSafe(statePath, {});
  const force = Boolean(opts.force);
  const cooldownHours =
    typeof opts.cooldownHours === 'number' && Number.isFinite(opts.cooldownHours) && opts.cooldownHours >= 0
      ? opts.cooldownHours
      : DEFAULT_COOLDOWN_HOURS;

  if (config.autoUpdateDicts === false) {
    return {
      shouldCheck: false,
      reason: 'disabled',
      dataDir,
      configPath,
      statePath,
      config,
      state,
    };
  }

  if (!force && state && typeof state.lastCheckedAt === 'string') {
    const lastTs = Date.parse(state.lastCheckedAt);
    const cooldownMs = cooldownHours * 3600 * 1000;
    if (Number.isFinite(lastTs) && cooldownMs > 0 && Date.now() - lastTs < cooldownMs) {
      return {
        shouldCheck: false,
        reason: 'cooldown',
        dataDir,
        configPath,
        statePath,
        config,
        state,
      };
    }
  }

  return {
    shouldCheck: true,
    reason: force ? 'forced' : 'due',
    dataDir,
    configPath,
    statePath,
    config,
    state,
  };
}

export function writeAtomicUtf8(destPath, content) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    // 先落盘再替换，避免断电后留下空文件
    const fd = fs.openSync(tmpPath, 'w');
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

/**
 * 获取 Release 附件的 SHA-256：优先读取 GitHub API 的 digest，不可用时读取同版 SHA256SUMS.txt。两者都没有时返回 null。
 */
export async function fetchExpectedSha256({ repo, tag, assetName, baseUrl, apiBaseUrl }) {
  const get = async (url) => {
    try {
      const resp = await fetch(url, {
        headers: { 'User-Agent': 'antigravity-zh-patch' },
        signal: AbortSignal.timeout(10000),
      });
      return resp.ok ? await resp.text() : null;
    } catch {
      return null;
    }
  };

  const release = await get(`${apiBaseUrl}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`);
  if (release) {
    try {
      const asset = JSON.parse(release).assets.find((item) => item.name === assetName);
      const digest = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest);
      if (digest) return digest[1].toLowerCase();
    } catch {
      // 响应中没有可用的 digest，继续尝试校验文件
    }
  }

  const sums = await get(`${baseUrl}/${repo}/releases/download/${encodeURIComponent(tag)}/SHA256SUMS.txt`);
  for (const line of (sums || '').split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)$/i.exec(line.trim());
    if (m && m[2] === assetName) return m[1].toLowerCase();
  }
  return null;
}

async function downloadReleaseZip(url) {
  const resp = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'antigravity-zh-patch' },
    signal: AbortSignal.timeout(20000),
  });
  if (!resp.ok) {
    throw new Error(`下载 Release 压缩包失败：HTTP ${resp.status}`);
  }
  const lenHeader = Number(resp.headers.get('content-length') || '0');
  if (Number.isFinite(lenHeader) && lenHeader > MAX_ZIP_BYTES) {
    throw new Error(`Release 压缩包体积异常 (${lenHeader} bytes)`);
  }
  const ab = await resp.arrayBuffer();
  const buf = Buffer.from(ab);
  if (buf.length > MAX_ZIP_BYTES) {
    throw new Error(`Release 压缩包超出 10 MiB 限制 (${buf.length} bytes)`);
  }
  return buf;
}

/**
 * 从 GitHub Releases 检查并同步最新词典到本机用户目录，绝不修改项目目录、app.asar、custom.json 与 config.json。
 * @param {{ dataDir?: string, repo?: string, assetName?: string, baseUrl?: string, apiBaseUrl?: string, cooldownHours?: number, force?: boolean, includeAllSources?: boolean }} [opts]
 */
export async function syncDictsFromRelease(opts = {}) {
  const check = shouldCheckReleaseSync(opts);
  if (!check.shouldCheck) {
    return {
      action: check.reason,
      dataDir: check.dataDir,
      tag: check.state && check.state.appliedTag ? check.state.appliedTag : null,
      updatedFiles: [],
    };
  }

  const repo = opts.repo || DEFAULT_RELEASE_REPO;
  const assetName = opts.assetName || DEFAULT_RELEASE_ASSET;
  const baseUrl = String(opts.baseUrl || 'https://github.com').replace(/\/+$/, '');
  const force = Boolean(opts.force);

  const latestTag = await resolveLatestReleaseTag({
    repo,
    baseUrl,
    apiBaseUrl: opts.apiBaseUrl,
  });

  const nowIso = new Date().toISOString();
  const prevState = check.state && typeof check.state === 'object' ? check.state : {};

  const dictsDir = path.join(check.dataDir, 'dicts');
  const older = isOlder(latestTag, bundledVersion) || isOlder(latestTag, prevState.appliedTag);
  if (!force && (older || (prevState.appliedTag === latestTag && releaseFilesIntact(prevState, dictsDir)))) {
    writeAtomicUtf8(
      check.statePath,
      JSON.stringify(
        {
          ...prevState,
          lastCheckedAt: nowIso,
          latestTag,
        },
        null,
        2
      ) + '\n'
    );
    return {
      action: older ? 'older-release' : 'up-to-date',
      dataDir: check.dataDir,
      tag: latestTag,
      updatedFiles: [],
    };
  }

  const downloadUrl = `${baseUrl}/${repo}/releases/download/${encodeURIComponent(latestTag)}/${encodeURIComponent(assetName)}`;
  const expectedSha256 = await fetchExpectedSha256({
    repo,
    tag: latestTag,
    assetName,
    baseUrl,
    apiBaseUrl: String(opts.apiBaseUrl || 'https://api.github.com').replace(/\/+$/, ''),
  });
  const zipBuf = await downloadReleaseZip(downloadUrl);
  const verified = expectedSha256 !== null;
  if (verified && crypto.createHash('sha256').update(zipBuf).digest('hex') !== expectedSha256) {
    throw new Error(`Release 压缩包 SHA-256 校验失败（${latestTag}），已保留现有词典`);
  }
  const extractedDicts = extractDictsFromZipBuffer(zipBuf);
  const toolUpdate = detectToolUpdate(zipBuf, latestTag);

  // 首次检查或修复其他词典时，不要把手动更新的社区词库换回同版随包文件。
  const keepCommunity = !force && prevState.manualCommunity && !isOlder(prevState.manualCommunity, latestTag)
    && releaseFilesIntact({ ...prevState, updatedFiles: communityFiles }, dictsDir);
  const communityPath = path.join(dictsDir, '00_community_zh.json');
  let backupPath = null;
  if (!keepCommunity && fs.existsSync(communityPath)) {
    backupPath = path.join(check.dataDir, 'backups', '00_community_zh.prev.json');
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.copyFileSync(communityPath, backupPath);
  }

  const updatedFiles = [];
  for (const [fileName, content] of Object.entries(extractedDicts)) {
    if (keepCommunity && communityFiles.includes(fileName)) continue;
    writeAtomicUtf8(path.join(dictsDir, fileName), content);
    updatedFiles.push(fileName);
  }
  updatedFiles.sort();

  const useAllSources =
    opts.includeAllSources !== undefined
      ? Boolean(opts.includeAllSources)
      : Boolean(check.config && check.config.autoUpdateIncludeAllSources);

  let allSourcesResult = null;
  if (useAllSources && !keepCommunity) {
    allSourcesResult = await updateCommunityDicts({
      dataDir: check.dataDir,
      includeAllSources: true,
      localOnly: true,
    });
  }

  const trackedFiles = keepCommunity ? [...updatedFiles, ...communityFiles].sort() : updatedFiles;
  writeAtomicUtf8(
    check.statePath,
    JSON.stringify(
      {
        lastCheckedAt: nowIso,
        latestTag,
        appliedTag: latestTag,
        verified,
        toolUpdate,
        lastUpdatedAt: nowIso,
        hashes: Object.fromEntries(trackedFiles.map((name) => [name, sha256File(path.join(dictsDir, name))])),
        updatedFiles: trackedFiles,
        manualCommunity: keepCommunity ? prevState.manualCommunity : undefined,
      },
      null,
      2
    ) + '\n'
  );

  return {
    action: 'updated',
    dataDir: check.dataDir,
    tag: latestTag,
    updatedFiles,
    verified,
    toolUpdate,
    backupPath,
    allSourcesResult,
  };
}
