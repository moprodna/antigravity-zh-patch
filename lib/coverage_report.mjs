import fs from 'node:fs';
import path from 'node:path';
import '../runtime/dom_translator.js';
import { normalizeText, OFFICIAL_EXACT_FILE, OFFICIAL_TEMPLATES_FILE, readCatalogSnapshots, sampleTexts } from './official_catalog.mjs';
import { writeAtomicUtf8 } from './release_dicts.mjs';

const translator = globalThis.__AGY_ZH_TRANSLATOR__;
const COMMUNITY_FILE = '00_community_zh.json';
const SPECIAL_FILES = new Set(['regex_rules.json', 'menus_tray.json', 'custom.json', COMMUNITY_FILE]);

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

/** 按 zh_loader.cjs 的加载顺序合并词典，返回与运行时一致的翻译函数。 */
function createTranslator(dataDir, useOfficial) {
  const dictsDir = path.join(dataDir, 'dicts');
  const officialDir = path.join(dataDir, 'official');
  const projectFiles = fs.existsSync(dictsDir)
    ? fs.readdirSync(dictsDir).filter((name) => name.endsWith('.json') && !SPECIAL_FILES.has(name)).sort()
    : [];
  const layers = [
    path.join(dictsDir, COMMUNITY_FILE),
    ...(useOfficial ? [path.join(officialDir, OFFICIAL_EXACT_FILE)] : []),
    ...projectFiles.map((name) => path.join(dictsDir, name)),
    path.join(dictsDir, 'custom.json'),
  ];
  const exact = Object.create(null);
  for (const file of layers) {
    for (const [k, v] of Object.entries(readJson(file, {}) || {})) {
      if (typeof v === 'string' && v) exact[k] = v;
    }
  }
  const maps = translator.buildExactMaps(exact);
  const rules = translator.compileRegexRules(readJson(path.join(dictsDir, 'regex_rules.json'), []));
  const templates = translator.buildTemplateIndex(
    useOfficial ? readJson(path.join(officialDir, OFFICIAL_TEMPLATES_FILE), []) : []
  );
  return (text) => translator.translateText(text, maps.exactMap, rules, maps.lowerExactMap, { templates });
}

/**
 * 用官方英文清单检查当前词典的覆盖情况。没有官方清单时返回 null。
 * 这里检查的是文案能否匹配，不代表每条都会出现在界面上，也不代替实机验收。
 */
export function analyzeCoverage(dataDir) {
  const { current, previous } = readCatalogSnapshots(dataDir);
  if (!Array.isArray(current?.sources)) return null;

  const useOfficial = readJson(path.join(dataDir, 'config.json'), {})?.useOfficialCatalog !== false;
  const withoutOfficial = createTranslator(dataDir, false);
  const effective = createTranslator(dataDir, useOfficial);
  const covers = (translate, samples) => samples.every((s) => translate(s) !== null);

  const previousSources = Array.isArray(previous?.sources) ? new Set(previous.sources) : null;
  const ambiguousSources = new Map((current.ambiguous || []).map((item) => [item.source, item.translations]));
  const result = {
    version: current.version,
    previousVersion: previousSources ? previous.version : null,
    useOfficial,
    checked: 0,
    uncheckable: 0,
    coveredWithoutOfficial: 0,
    covered: 0,
    addedCount: 0,
    added: [],
    missing: [],
  };

  for (const source of current.sources) {
    const isNew = previousSources !== null && !previousSources.has(source);
    if (isNew) result.addedCount++;
    const samples = sampleTexts(source).filter((s) => /[A-Za-z]/.test(s));
    if (samples.length === 0) {
      result.uncheckable++;
      continue;
    }
    result.checked++;
    if (covers(withoutOfficial, samples)) result.coveredWithoutOfficial++;
    if (covers(effective, samples)) {
      result.covered++;
      continue;
    }
    const translations = ambiguousSources.get(normalizeText(source).trim());
    const item = translations ? { source, translations } : { source };
    (isNew ? result.added : result.missing).push(item);
  }
  return result;
}

function percent(part, total) {
  return total === 0 ? '0.0%' : `${((part / total) * 100).toFixed(1)}%`;
}

function formatItems(items) {
  if (items.length === 0) return ['（无）'];
  return items.map((item) => {
    const hint = item.translations ? `（官方有多种译法：${item.translations.join(' / ')}）` : '';
    return `- ${JSON.stringify(item.source)}${hint}`;
  });
}

export function formatReport(r) {
  return [
    `# 漏译报告 · Antigravity ${r.version}`,
    '',
    '由本机客户端的官方英文清单生成，仅供本机排查。清单文案归原作者所有，反馈问题时请只摘录相关条目。',
    '',
    `- 可检查文案：${r.checked} 条`,
    `- 不含官方译文时可匹配：${r.coveredWithoutOfficial} 条（${percent(r.coveredWithoutOfficial, r.checked)}）`,
    `- 当前可匹配：${r.covered} 条（${percent(r.covered, r.checked)}）${r.useOfficial ? '' : '，官方译文已在 config.json 中关闭'}`,
    `- 无法整句检查：${r.uncheckable} 条（含链接、粗体等富文本，或不含英文）`,
    '',
    '“可匹配”只表示词典中有对应译法，不代表每条文案都会出现在界面上。单个英文词仅在按钮、菜单等控件中翻译。',
    '',
    r.previousVersion === null
      ? '## 本次更新新增且未覆盖\n\n尚无上一版清单，客户端下次更新后开始对比。'
      : `## 相比 ${r.previousVersion} 新增且未覆盖（${r.added.length} 条，共新增 ${r.addedCount} 条）\n\n${formatItems(r.added).join('\n')}`,
    '',
    `## ${r.previousVersion === null ? '未覆盖' : '其他未覆盖'}（${r.missing.length} 条）`,
    '',
    ...formatItems(r.missing),
    '',
  ].join('\n');
}

export function writeCoverageReport(dataDir) {
  const result = analyzeCoverage(dataDir);
  if (!result) return null;
  const safeVersion = String(result.version).replace(/[^A-Za-z0-9._-]+/g, '_');
  const reportPath = path.join(dataDir, 'reports', `coverage-${safeVersion}.md`);
  writeAtomicUtf8(reportPath, formatReport(result));
  return { ...result, reportPath };
}
