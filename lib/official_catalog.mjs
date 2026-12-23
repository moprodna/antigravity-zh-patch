import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { sanitizeCommunityEntries } from './community_dicts.mjs';
import { writeAtomicUtf8 } from './release_dicts.mjs';

// 官方译文只从用户本机已安装的客户端读取并写入用户目录，绝不进入仓库或分发包。
// 不能放在 dicts/ 下：v1.0.9 及更早的加载器会无条件读取该目录中的所有 JSON，且没有单词保护。
export const OFFICIAL_EXACT_FILE = 'exact.json';
export const OFFICIAL_TEMPLATES_FILE = 'templates.json';

// 生成规则变化时递增，使旧缓存失效
const BUILDER_VERSION = 1;
const EN_ENTRY = 'i18n/en.json';
const ZH_ENTRY = 'i18n/zh-CN.json';
const MAX_CATALOG_BYTES = 20 * 1024 * 1024;
const MIN_MESSAGES = 500;
const MAX_TEMPLATE_VARS = 4;
const MIN_TEMPLATE_WORDS = 3;

const EOCD_SIG = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const HAN_RE = /[\u4e00-\u9fff]/;
const NUMERIC_VAR_RE = /(?:^|_)(?:COUNT|NUM|NUMBER|TOTAL|PERCENT|PERCENTAGE|SECONDS|MINUTES|HOURS|DAYS)(?:_|$)/i;
const RICH_TEXT_VAR_RE = /^(?:START|END|BEGIN|CLOSE)_/i;

export function resolveLanguageServerPath(installDir) {
  return path.join(installDir, 'resources', 'bin', 'language_server.exe');
}

/** 与 runtime/dom_translator.js 的 normalizeLookupKey 保持一致。 */
export function normalizeText(str) {
  return str
    .replace(/…/g, '...')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ');
}

function readCentralDirectory(buf, eocdPos) {
  if (eocdPos + 22 > buf.length) return null;
  const total = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);
  const zipStart = eocdPos - cdSize - cdOffset;
  if (total === 0 || zipStart < 0 || buf.readUInt32LE(zipStart) !== 0x04034b50) return null;

  const entries = new Map();
  let cursor = zipStart + cdOffset;
  for (let i = 0; i < total; i++) {
    if (cursor + 46 > eocdPos || buf.readUInt32LE(cursor) !== 0x02014b50) return null;
    const nameLen = buf.readUInt16LE(cursor + 28);
    const next = cursor + 46 + nameLen + buf.readUInt16LE(cursor + 30) + buf.readUInt16LE(cursor + 32);
    if (next > eocdPos) return null;
    entries.set(buf.toString('utf8', cursor + 46, cursor + 46 + nameLen), {
      method: buf.readUInt16LE(cursor + 10),
      compSize: buf.readUInt32LE(cursor + 20),
      localPos: zipStart + buf.readUInt32LE(cursor + 42),
    });
    cursor = next;
  }
  return entries;
}

function readCatalogEntry(buf, entry, name) {
  const pos = entry.localPos;
  if (pos + 30 > buf.length || buf.readUInt32LE(pos) !== 0x04034b50) {
    throw new Error(`内嵌资源条目损坏：${name}`);
  }
  const start = pos + 30 + buf.readUInt16LE(pos + 26) + buf.readUInt16LE(pos + 28);
  const end = start + entry.compSize;
  if (end > buf.length || entry.compSize > MAX_CATALOG_BYTES) {
    throw new Error(`内嵌资源条目越界：${name}`);
  }
  const raw = buf.subarray(start, end);
  let data;
  if (entry.method === 0) data = raw;
  else if (entry.method === 8) data = zlib.inflateRawSync(raw, { maxOutputLength: MAX_CATALOG_BYTES });
  else throw new Error(`内嵌资源压缩方式不受支持：${name}`);
  const parsed = JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`内嵌语言文件格式无效：${name}`);
  }
  return parsed;
}

/**
 * 从 language_server 二进制的内嵌 ZIP 中只读解析官方中英文目录。不执行该程序，也不修改它。
 * @param {Buffer} buf
 * @returns {{ en: object, zh: object } | null} 客户端未内置中文目录时返回 null
 */
export function readEmbeddedCatalogs(buf) {
  let pos = buf.indexOf(EOCD_SIG);
  while (pos !== -1) {
    const entries = readCentralDirectory(buf, pos);
    if (entries && entries.has(EN_ENTRY) && entries.has(ZH_ENTRY)) {
      return {
        en: readCatalogEntry(buf, entries.get(EN_ENTRY), EN_ENTRY),
        zh: readCatalogEntry(buf, entries.get(ZH_ENTRY), ZH_ENTRY),
      };
    }
    pos = buf.indexOf(EOCD_SIG, pos + 4);
  }
  return null;
}

function messageOf(entry) {
  if (typeof entry === 'string') return entry;
  return entry && typeof entry.message === 'string' ? entry.message : null;
}

/** 将文案拆为交替的字面量与变量。$$ 表示字面量 $；# 与 {NAME} 仅在复数分支中是变量。 */
function tokenize(text, inPlural) {
  const re = inPlural ? /\$\$|\$([A-Za-z0-9_@]+)\$|\{\s*(\w+)\s*\}|#/g : /\$\$|\$([A-Za-z0-9_@]+)\$/g;
  const tokens = [];
  let lit = '';
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    lit += text.slice(last, m.index);
    last = re.lastIndex;
    if (m[0] === '$$') {
      lit += '$';
      continue;
    }
    const name = (m[1] || m[2] || '#').toUpperCase();
    tokens.push({ lit }, { name, numeric: name === '#' || NUMERIC_VAR_RE.test(name) });
    lit = '';
  }
  tokens.push({ lit: lit + text.slice(last) });
  return tokens;
}

/** 解析整条即为 {COUNT, plural, ...} 的文案，返回 分支名 -> 分支正文；其他 ICU 写法返回 null。 */
function parsePlural(text) {
  const head = /^\{\s*(\w+)\s*,\s*plural\s*,\s*/.exec(text);
  if (!head || !text.endsWith('}')) return null;
  const body = text.slice(head[0].length, -1);
  const branches = new Map();
  let i = 0;
  while (i < body.length) {
    const sel = /^\s*(=\d+|\w+)\s*\{/.exec(body.slice(i));
    if (!sel) return body.slice(i).trim() === '' ? branches : null;
    i += sel[0].length;
    const start = i;
    let depth = 1;
    while (i < body.length && depth > 0) {
      if (body[i] === '{') depth++;
      else if (body[i] === '}') depth--;
      i++;
    }
    if (depth !== 0) return null;
    branches.set(sel[1], body.slice(start, i - 1));
  }
  return branches;
}

function tokenizePluralBranch(text, count) {
  const tokens = tokenize(count === null ? text : text.replaceAll('#', count), true);
  // 残留花括号说明还有嵌套语法，不能当作普通文案
  return tokens.some((t) => t.lit && /[{}]/.test(t.lit)) ? null : tokens;
}

/** 将一条中英文案展开为若干 token 对；无法安全处理时返回跳过原因。 */
function expandPair(enText, zhText) {
  if (!/\{\s*\w+\s*,/.test(enText)) {
    return { pairs: [{ en: tokenize(enText, false), zh: tokenize(zhText, false) }] };
  }
  const enBranches = parsePlural(enText);
  const zhBranches = parsePlural(zhText);
  if (!enBranches || !zhBranches || !zhBranches.has('other')) return { reason: 'icu' };
  const pairs = [];
  for (const [sel, enBranch] of enBranches) {
    const exactCount = sel === 'one' ? '1' : sel.startsWith('=') ? sel.slice(1) : null;
    if (exactCount === null && sel !== 'other') return { reason: 'icu' };
    const en = tokenizePluralBranch(enBranch, exactCount);
    const zh = tokenizePluralBranch(zhBranches.get(sel) ?? zhBranches.get('other'), exactCount);
    if (!en || !zh) return { reason: 'icu' };
    pairs.push({ en, zh });
  }
  return { pairs };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 取可作索引的首词或尾词：该词必须完整落在模板的字面量内，变量取值不会改变它。 */
function templateKey(firstLit, lastLit) {
  const head = /^[^A-Za-z]*([A-Za-z]+)[^A-Za-z]/.exec(firstLit);
  if (head) return `h:${head[1]}`;
  const tail = /[^A-Za-z]([A-Za-z]+)[^A-Za-z]*$/.exec(lastLit);
  return tail ? `t:${tail[1]}` : null;
}

function buildTemplate(enTokens, zhTokens) {
  const vars = enTokens.filter((t) => t.name);
  if (vars.some((v) => RICH_TEXT_VAR_RE.test(v.name))) return { reason: 'richText' };
  if (vars.length > MAX_TEMPLATE_VARS) return { reason: 'tooBroad' };

  const lits = enTokens.filter((t) => !t.name).map((t) => normalizeText(t.lit));
  lits[0] = lits[0].trimStart();
  lits[lits.length - 1] = lits[lits.length - 1].trimEnd();
  // 相邻变量之间没有可辨认的分隔符时，无法确定各自的取值
  if (lits.slice(1, -1).some((lit) => lit.trim() === '')) return { reason: 'tooBroad' };

  const words = lits.join(' \u0000 ').match(/[A-Za-z]{2,}/g) || [];
  // 只有数字变量的短模板足够明确；含任意文本的模板必须有更多固定词，避免误译用户内容
  if (words.length < (vars.every((v) => v.numeric) ? 1 : MIN_TEMPLATE_WORDS)) return { reason: 'tooBroad' };

  const key = templateKey(lits[0], lits[lits.length - 1]);
  if (!key) return { reason: 'tooBroad' };

  const groupOf = new Map();
  let pattern = '^';
  let group = 0;
  enTokens.forEach((t, i) => {
    if (!t.name) {
      pattern += escapeRegExp(lits[i / 2]);
      return;
    }
    group++;
    if (!groupOf.has(t.name)) groupOf.set(t.name, group);
    pattern += t.numeric ? '(\\d[\\d.,]*)' : '(.+?)';
  });
  pattern += '$';

  let replace = '';
  for (const t of zhTokens) {
    if (!t.name) {
      replace += t.lit.replace(/\$/g, '$$$$');
    } else {
      if (!groupOf.has(t.name)) return { reason: 'mismatch' };
      replace += `$${groupOf.get(t.name)}`;
    }
  }
  return { rule: { key, pattern, replace: replace.trim() } };
}

/** 收集译法；同一原文出现不同译法时标记为多义。 */
function addVariant(map, key, value) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(value);
}

/**
 * 将官方中英文目录转换为运行时词典。一词多译、富文本和过于宽泛的模板都会跳过。
 */
export function buildOfficialDict(en, zh) {
  const statics = new Map();
  const templates = new Map();
  const skipped = { untranslated: 0, icu: 0, richText: 0, tooBroad: 0, mismatch: 0, filtered: 0 };
  let messages = 0;

  for (const id of Object.keys(en)) {
    const enText = messageOf(en[id]);
    if (enText === null) continue;
    messages++;
    const zhText = messageOf(zh[id]);
    if (zhText === null || !HAN_RE.test(zhText)) {
      skipped.untranslated++;
      continue;
    }
    const { pairs, reason } = expandPair(enText, zhText);
    if (!pairs) {
      skipped[reason]++;
      continue;
    }
    for (const pair of pairs) {
      if (pair.en.length === 1) {
        if (pair.zh.length !== 1) {
          skipped.mismatch++;
          continue;
        }
        addVariant(statics, normalizeText(pair.en[0].lit).trim(), pair.zh[0].lit.trim());
        continue;
      }
      const built = buildTemplate(pair.en, pair.zh);
      if (built.reason) skipped[built.reason]++;
      else addVariant(templates, JSON.stringify([built.rule.key, built.rule.pattern]), built.rule.replace);
    }
  }

  const ambiguous = [];
  const candidates = Object.create(null);
  for (const [source, variants] of statics) {
    if (variants.size > 1) ambiguous.push({ source, translations: [...variants] });
    else candidates[source] = [...variants][0];
  }
  // 复用社区词库的清洗规则：剔除短关键词、系统目录名和非法键
  const { entries: exact, skipped: filtered } = sanitizeCommunityEntries(candidates);
  skipped.filtered += filtered;

  const rules = [];
  for (const [id, variants] of templates) {
    const [key, pattern] = JSON.parse(id);
    const [replace] = variants;
    if (variants.size > 1) ambiguous.push({ source: pattern, translations: [...variants] });
    else if (!HAN_RE.test(replace) || replace.includes('反重力')) skipped.filtered++;
    else rules.push({ key, pattern, replace });
  }

  return {
    exact,
    rules,
    ambiguous,
    stats: { messages, exact: Object.keys(exact).length, templates: rules.length, ambiguous: ambiguous.length, skipped },
  };
}

function assertUsableCatalogs({ en, zh }) {
  const ids = Object.keys(en);
  const translated = ids.filter((id) => HAN_RE.test(messageOf(zh[id]) || '')).length;
  if (ids.length < MIN_MESSAGES || translated < ids.length / 2) {
    throw new Error(`官方语言目录内容异常（${ids.length} 条，含中文 ${translated} 条）`);
  }
}

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function catalogPaths(dataDir) {
  const officialDir = path.join(dataDir, 'official');
  return {
    exactPath: path.join(officialDir, OFFICIAL_EXACT_FILE),
    templatesPath: path.join(officialDir, OFFICIAL_TEMPLATES_FILE),
    statePath: path.join(officialDir, 'state.json'),
    currentPath: path.join(officialDir, 'catalog-current.json'),
    previousPath: path.join(officialDir, 'catalog-previous.json'),
  };
}

/** 去重后的官方英文文案，供漏译报告使用。 */
function collectSources(en) {
  return [...new Set(Object.values(en).map(messageOf).filter((t) => t !== null))].sort();
}

/**
 * 按需从本机客户端刷新官方词典。客户端文件未变化时直接使用缓存；任何失败都保留上一次的结果，不影响打补丁。
 * @param {{ installDir: string, dataDir: string, version?: string, force?: boolean }} opts
 */
export function refreshOfficialCatalog(opts) {
  const paths = catalogPaths(opts.dataDir);
  if (readJson(path.join(opts.dataDir, 'config.json'), {})?.useOfficialCatalog === false) {
    return { action: 'disabled' };
  }
  const serverPath = resolveLanguageServerPath(opts.installDir);
  try {
    if (!fs.existsSync(serverPath)) return { action: 'unavailable' };
    const stat = fs.statSync(serverPath);
    const fingerprint = `${BUILDER_VERSION}:${stat.size}:${stat.mtimeMs}`;
    const state = readJson(paths.statePath, null);
    const cached =
      state?.fingerprint === fingerprint &&
      (state.action === 'unavailable' || [paths.exactPath, paths.templatesPath, paths.currentPath].every((p) => fs.existsSync(p)));
    if (!opts.force && cached) {
      return { action: state.action === 'unavailable' ? 'unavailable' : 'cached', version: state.version, stats: state.stats };
    }

    const version = opts.version || 'unknown';
    const catalogs = readEmbeddedCatalogs(fs.readFileSync(serverPath));
    if (!catalogs) {
      writeAtomicUtf8(paths.statePath, JSON.stringify({ fingerprint, version, action: 'unavailable' }, null, 2) + '\n');
      return { action: 'unavailable', version };
    }
    assertUsableCatalogs(catalogs);
    const built = buildOfficialDict(catalogs.en, catalogs.zh);

    const sources = collectSources(catalogs.en);
    const current = readJson(paths.currentPath, null);
    // 仅在英文文案真正变化时轮换快照，重复打补丁不会冲掉上一版对照
    if (Array.isArray(current?.sources) && JSON.stringify(current.sources) !== JSON.stringify(sources)) {
      fs.copyFileSync(paths.currentPath, paths.previousPath);
    }
    writeAtomicUtf8(paths.exactPath, JSON.stringify(built.exact, null, 2) + '\n');
    writeAtomicUtf8(paths.templatesPath, JSON.stringify(built.rules, null, 2) + '\n');
    writeAtomicUtf8(paths.currentPath, JSON.stringify({ version, sources, ambiguous: built.ambiguous }, null, 2) + '\n');
    // 状态最后写入：中途失败时下次会重新生成
    writeAtomicUtf8(
      paths.statePath,
      JSON.stringify({ fingerprint, version, action: 'updated', stats: built.stats }, null, 2) + '\n'
    );
    return { action: 'updated', version, stats: built.stats };
  } catch (err) {
    return { action: 'failed', error: err && err.message ? err.message : String(err) };
  }
}

/** 只读返回本机官方译文的当前状态，不触发提取。 */
export function readOfficialStatus(dataDir) {
  if (readJson(path.join(dataDir, 'config.json'), {})?.useOfficialCatalog === false) return { action: 'disabled' };
  const paths = catalogPaths(dataDir);
  const state = readJson(paths.statePath, null);
  if (state?.action === 'unavailable') return { action: 'unavailable', version: state.version };
  if (!state?.stats || !fs.existsSync(paths.exactPath)) return { action: 'missing' };
  return { action: 'cached', version: state.version, stats: state.stats };
}

export function readCatalogSnapshots(dataDir) {
  const paths = catalogPaths(dataDir);
  return { current: readJson(paths.currentPath, null), previous: readJson(paths.previousPath, null) };
}

/** 生成用于检验覆盖情况的示例文本；富文本会被界面拆成多个节点，无法整句检验，返回空数组。 */
export function sampleTexts(source) {
  const expanded = expandPair(source, source);
  if (!expanded.pairs) return [];
  const samples = [];
  for (const { en } of expanded.pairs) {
    if (en.some((t) => t.name && RICH_TEXT_VAR_RE.test(t.name))) return [];
    samples.push(en.map((t) => (t.name ? (t.numeric ? '5' : 'Sample') : t.lit)).join(''));
  }
  return samples;
}
