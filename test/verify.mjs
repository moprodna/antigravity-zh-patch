import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

process.noAsar = true;

import {
  computeAsarIntegrity,
  encodeAsarHeader,
  readAsarFile,
  readAsarHeader,
  rebuildAsarWithOverrides,
  verifyAsarArchive,
} from '../lib/asar.mjs';
import { sanitizeCommunityEntries, sanitizeRegexPatterns } from '../lib/community_dicts.mjs';
import { analyzeCoverage, formatReport } from '../lib/coverage_report.mjs';
import { buildOfficialDict, readEmbeddedCatalogs, refreshOfficialCatalog } from '../lib/official_catalog.mjs';
import { getStatus, injectHookIntoMain, PATCH_MARKER, patchAntigravity, pruneOldBackups, restoreAntigravity, syncRuntimeAndDicts } from '../lib/patcher.mjs';
import {
  extractDictsFromZipBuffer,
  readToolUpdate,
  rememberCommunityUpdate,
  resolveLatestReleaseTag,
  shouldCheckReleaseSync,
  syncDictsFromRelease,
} from '../lib/release_dicts.mjs';
import { checkElectronFuses, classifyAntigravityProcesses, sanitizeVersionForFilename, sha256File } from '../lib/safety.mjs';

// 独立硬编码 Electron 官方 Fuse Sentinel，不从 safety.mjs 导入，确保源码改错时测试能立刻捕获
const OFFICIAL_FUSE_SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 'ascii');
const SAFE_DUMMY_EXE = Buffer.concat([
  Buffer.from('MZ-dummy-exe'),
  OFFICIAL_FUSE_SENTINEL,
  Buffer.from([1, 9]),
  Buffer.from('101100011', 'ascii'),
]);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, '..');
const REAL_INSTALL_DIR = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  'Programs',
  'antigravity'
);
const REAL_ASAR = path.join(REAL_INSTALL_DIR, 'resources', 'app.asar');
const REAL_VERSION_FILE = path.join(REAL_INSTALL_DIR, 'version');

function createSyntheticAsar(destPath, version = '2.33.0', pkgOverrides = {}) {
  const mainRel = pkgOverrides.main || 'dist/main.js';
  const mainLeaf = path.posix.basename(mainRel);
  const pkgBuf = Buffer.from(JSON.stringify({ name: 'synthetic-app', version, main: mainRel, ...pkgOverrides }, null, 2), 'utf8');
  const mainBuf = Buffer.from("'use strict';\nconsole.log('boot');\n", 'utf8');
  const constBuf = Buffer.from("'use strict';\nexports.FLAG = 42;\n", 'utf8');

  const headerObj = {
    files: {
      'package.json': {
        size: pkgBuf.length,
        offset: '0',
        integrity: computeAsarIntegrity(pkgBuf),
      },
      dist: {
        files: {
          [mainLeaf]: {
            size: mainBuf.length,
            offset: String(pkgBuf.length),
            integrity: computeAsarIntegrity(mainBuf),
          },
          'constants.js': {
            size: constBuf.length,
            offset: String(pkgBuf.length + mainBuf.length),
            integrity: computeAsarIntegrity(constBuf),
          },
          'unpacked-bin.node': {
            size: 16,
            unpacked: true,
          },
          'linked.js': {
            link: 'dist/constants.js',
          },
        },
      },
    },
  };
  const headerBuf = encodeAsarHeader(headerObj);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, Buffer.concat([headerBuf, pkgBuf, mainBuf, constBuf]));
}

function runTest(name, fn) {
  fn();
  console.log(`[PASS] ${name}`);
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-zh-test-'));

try {
  // 1. 校验所有 JSON 词典文件与正则表达式
  runTest('词典 JSON 解析与正则表达式合法性检查', () => {
    const dictsDir = path.join(PROJECT_DIR, 'dicts');
    const files = fs.readdirSync(dictsDir).filter((f) => f.endsWith('.json'));
    assert.ok(files.length >= 5, '词典文件数量应不少于 5 个');
    for (const f of files) {
      const data = JSON.parse(fs.readFileSync(path.join(dictsDir, f), 'utf8'));
      if (f === 'regex_rules.json') {
        assert.ok(Array.isArray(data));
        for (const r of data) {
          assert.equal(typeof r.pattern, 'string');
          assert.equal(typeof r.replace, 'string');
          new RegExp(r.pattern);
        }
      } else if (f === 'menus_tray.json') {
        assert.equal(typeof data.exact, 'object');
        assert.ok(Array.isArray(data.regexRules));
        for (const r of data.regexRules) {
          new RegExp(r.pattern);
        }
      } else {
        assert.equal(typeof data, 'object');
      }
    }
  });

  // 2. 校验所有 JS / CJS / MJS 文件语法
  runTest('所有源码文件 node --check 语法检查', () => {
    const targets = [
      path.join(PROJECT_DIR, 'cli.mjs'),
      path.join(PROJECT_DIR, 'lib', 'asar.mjs'),
      path.join(PROJECT_DIR, 'lib', 'base_regex_rules.mjs'),
      path.join(PROJECT_DIR, 'lib', 'community_dicts.mjs'),
      path.join(PROJECT_DIR, 'lib', 'coverage_report.mjs'),
      path.join(PROJECT_DIR, 'lib', 'official_catalog.mjs'),
      path.join(PROJECT_DIR, 'lib', 'safety.mjs'),
      path.join(PROJECT_DIR, 'lib', 'patcher.mjs'),
      path.join(PROJECT_DIR, 'lib', 'release_dicts.mjs'),
      path.join(PROJECT_DIR, 'lib', 'zh_loader.cjs'),
      path.join(PROJECT_DIR, 'runtime', 'dom_translator.js'),
    ];
    for (const file of targets) {
      execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    }
  });

  // 3. 单元测试 DOM 翻译引擎核心逻辑
  runTest('dom_translator 核心词典与正则翻译逻辑验证', () => {
    const code = fs.readFileSync(path.join(PROJECT_DIR, 'runtime', 'dom_translator.js'), 'utf8');
    const cjsSandbox = { module: { exports: {} }, exports: {}, Set, Map, WeakMap, RegExp };
    cjsSandbox.exports = cjsSandbox.module.exports;
    vm.runInNewContext(code, cjsSandbox);
    const translator = cjsSandbox.module.exports;

    const common = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'dicts', 'common.json'), 'utf8'));
    const sidebar = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'dicts', 'sidebar_chat.json'), 'utf8'));
    const settings = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'dicts', 'settings.json'), 'utf8'));
    const titlebar = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'dicts', 'titlebar_menus.json'), 'utf8'));
    const regexRaw = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'dicts', 'regex_rules.json'), 'utf8'));

    const community = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'dicts', '00_community_zh.json'), 'utf8'));
    const overrides = { ...community, ...common, ...sidebar, ...settings, ...titlebar };
    assert.equal(overrides['Discard Changes'], '放弃更改');
    assert.equal(overrides.Extensions, '扩展');
    assert.equal(overrides['Creating Fork...'], '正在创建对话分支…');
    assert.equal(overrides['Did what I wanted'], '符合我的预期');
    const built = translator.buildExactMaps({ ...common, ...sidebar, ...settings, ...titlebar });
    const regexRules = translator.compileRegexRules(regexRaw);

    assert.equal(translator.translateText('View', built.exactMap, regexRules, built.lowerExactMap), '视图');
    assert.equal(translator.translateText('Window', built.exactMap, regexRules, built.lowerExactMap), '窗口');
    assert.equal(translator.translateText('Zoom In', built.exactMap, regexRules, built.lowerExactMap), '放大');
    assert.equal(translator.translateText('Zoom Out', built.exactMap, regexRules, built.lowerExactMap), '缩小');
    assert.equal(translator.translateText('Reset Zoom', built.exactMap, regexRules, built.lowerExactMap), '重置缩放');
    assert.equal(translator.translateText('Checking for updates\u2026', built.exactMap, regexRules, built.lowerExactMap), '正在检查更新...');
    assert.equal(translator.translateText('New Conversation (Ctrl+N)', built.exactMap, regexRules, built.lowerExactMap), '新建对话 (Ctrl+N)');
    assert.equal(translator.translateText('Zoom In (Ctrl+=)', built.exactMap, regexRules, built.lowerExactMap), '放大 (Ctrl+=)');
    assert.equal(translator.translateText('Send (Enter)', built.exactMap, regexRules, built.lowerExactMap), '发送 (Enter)');
    assert.equal(translator.translateText('UnmappedAction (Ctrl+K)', built.exactMap, regexRules, built.lowerExactMap), null);
    assert.equal(translator.translateText('Interface Layout', built.exactMap, regexRules, built.lowerExactMap), '界面布局');
    assert.equal(translator.translateText('Knowledge Work', built.exactMap, regexRules, built.lowerExactMap), '知识工作模式');
    assert.equal(translator.translateText('Software Engineering', built.exactMap, regexRules, built.lowerExactMap), '软件工程模式');
    assert.equal(translator.translateText('Queued Messages', built.exactMap, regexRules, built.lowerExactMap), '排队消息');
    assert.equal(translator.translateText('Send Immediately', built.exactMap, regexRules, built.lowerExactMap), '立即发送');
    assert.equal(translator.translateText('Give Feedback', built.exactMap, regexRules, built.lowerExactMap), '反馈建议');
    assert.equal(translator.translateText('Application', built.exactMap, regexRules, built.lowerExactMap), '应用程序');
    assert.equal(translator.translateText('Advanced', built.exactMap, regexRules, built.lowerExactMap), '高级');
    assert.equal(translator.translateText('Turbo', built.exactMap, regexRules, built.lowerExactMap), '极速模式 (Turbo)');
    assert.equal(
      translator.translateText("Default and Auto need the\n  terminal sandbox, which isn't available on this host.", built.exactMap, regexRules, built.lowerExactMap),
      '“默认”和“自动”模式需要终端沙箱，当前主机不可用。'
    );
    assert.equal(
      translator.translateText('The voice used in Voice mode. Powered by Gemini Live.', built.exactMap, regexRules, built.lowerExactMap),
      '语音模式使用的声音，由 Gemini Live 提供支持。'
    );
    assert.equal(
      translator.translateText("How loud Antigravity\u2019s voice is.", built.exactMap, regexRules, built.lowerExactMap),
      '调整 Antigravity 语音播报的音量。'
    );
    assert.equal(translator.translateText('  Tool Execution Policy  ', built.exactMap, regexRules, built.lowerExactMap), '  工具执行策略 (Tool Execution Policy)  ');
    assert.equal(translator.translateText('Thought for 12s', built.exactMap, regexRules, built.lowerExactMap), '已思考 12 秒');
    assert.equal(translator.translateText('5 minutes ago', built.exactMap, regexRules, built.lowerExactMap), '5 分钟前');
    assert.equal(translator.translateText('3 files changed', built.exactMap, regexRules, built.lowerExactMap), '3 个文件已变更');
    assert.equal(
      translator.translateText('12月2日周三, 19:35 – 23:43 · 20 turns', built.exactMap, regexRules, built.lowerExactMap),
      '12月2日周三, 19:35 – 23:43 · 20 轮对话'
    );
    assert.equal(translator.translateText('· 20 turns', built.exactMap, regexRules, built.lowerExactMap), '· 20 轮对话');
    assert.equal(translator.translateText('这里提到了 20 turns 但不是时间轴尾缀', built.exactMap, regexRules, built.lowerExactMap), null);
    assert.equal(translator.translateText('已有中文文本', built.exactMap, regexRules, built.lowerExactMap), null);
    assert.equal(translator.translateText('12345', built.exactMap, regexRules, built.lowerExactMap), null);
    assert.equal(translator.translateText('An unrelated English sentence in AI response.', built.exactMap, regexRules, built.lowerExactMap), null);

    // 验证短词（≤4 字符）UI 控件守卫：非控件正文跳过，UI 控件或属性放行，长词组正常放行
    assert.equal(translator.translateText('Run', built.exactMap, regexRules, built.lowerExactMap, { allowShortWord: false }), null);
    assert.equal(translator.translateText('Run', built.exactMap, regexRules, built.lowerExactMap, { allowShortWord: true }), '运行');
    assert.equal(translator.translateText('Plan', built.exactMap, regexRules, built.lowerExactMap, { allowShortWord: false }), null);
    assert.equal(translator.translateText('Plan', built.exactMap, regexRules, built.lowerExactMap, { allowShortWord: true }), '计划');
    assert.equal(
      translator.translateText('Interface Layout', built.exactMap, regexRules, built.lowerExactMap, { allowShortWord: false }),
      '界面布局'
    );

    // 验证社区词库安全清洗逻辑（含 { exact } 解包、反重力剔除、同形词过滤、中文句末英文句号修正、系统目录名剔除）
    const cleaned = sanitizeCommunityEntries({
      _comment: 'ignored',
      id: '编号',
      json: 'JSON',
      Downloads: '下载',
      Desktop: '桌面',
      '已有中文': '忽略',
      badObj: { nested: 'x' },
      Antigravity: '反重力',
      SameWord: 'SameWord',
      'Interface Layout': '界面布局',
      '  Give Feedback  ': '  反馈建议.  ',
    });
    assert.equal(Object.getPrototypeOf(cleaned.entries), null);
    assert.deepEqual({ ...cleaned.entries }, {
      'Interface Layout': '界面布局',
      'Give Feedback': '反馈建议。',
    });

    const cleanedWrapped = sanitizeCommunityEntries({
      exact: {
        'Save File': '保存文件.',
        'Ignore Meme': '请勿使用反重力',
        Gemini: 'Gemini',
      },
      patterns: [],
    });
    assert.equal(Object.getPrototypeOf(cleanedWrapped.entries), null);
    assert.deepEqual({ ...cleanedWrapped.entries }, {
      'Save File': '保存文件。',
    });

    // 验证社区动态正则清洗（{ regex, replacement } 转换、严格 ^...$ 锚定过滤、反重力剔除与中文句号规范化）
    const cleanedRegex = sanitizeRegexPatterns([
      { regex: '^(\\d+) tasks?$', replacement: '共 $1 项任务.' },
      { regex: '\\bJan\\b(?=\\s+\\d+日)', replacement: '1月' },
      { regex: '^Antigravity (\\d+)$', replacement: '反重力 $1' },
      { regex: '^[invalid(', replacement: '非法正则' },
      { pattern: '^Step (\\d+)$', replace: '第 $1 步', flags: 'i' },
    ]);
    assert.deepEqual(cleanedRegex.rules, [
      { pattern: '^(\\d+) tasks?$', replace: '共 $1 项任务。' },
      { pattern: '^Step (\\d+)$', replace: '第 $1 步', flags: 'i' },
    ]);
    assert.equal(cleanedRegex.skipped, 3);

    const communityFile = path.join(PROJECT_DIR, 'dicts', '00_community_zh.json');
    if (fs.existsSync(communityFile)) {
      const commObj = JSON.parse(fs.readFileSync(communityFile, 'utf8'));
      assert.equal(Object.prototype.hasOwnProperty.call(commObj, 'Downloads'), false);
      for (const [k, v] of Object.entries(commObj)) {
        assert.equal(v.includes('反重力'), false, `00_community_zh.json 不应包含「反重力」: ${k}`);
        assert.equal(/[\u4e00-\u9fff]\.$/.test(v), false, `00_community_zh.json 不应以中文后接英文句号结尾: ${k} -> ${v}`);
      }
    }

    const regexFile = path.join(PROJECT_DIR, 'dicts', 'regex_rules.json');
    if (fs.existsSync(regexFile)) {
      const regexArr = JSON.parse(fs.readFileSync(regexFile, 'utf8'));
      for (const r of regexArr) {
        assert.equal(r.pattern.startsWith('^') && r.pattern.endsWith('$'), true, `regex_rules.json 必须严格 ^...$ 锚定: ${r.pattern}`);
        assert.equal(r.replace.includes('反重力'), false, `regex_rules.json 不应包含「反重力」: ${r.pattern}`);
        assert.equal(/[\u4e00-\u9fff]\.$/.test(r.replace), false, `regex_rules.json 不应以中文后接英文句号结尾: ${r.pattern}`);
      }
    }

    // 验证 DOM 安全隔离规则（放行输入框 placeholder、保护无 value 的 option 与 AI 正文/Lexical 编辑器）
    const mockInput = { nodeType: 1, tagName: 'INPUT', isContentEditable: false, closest: () => null, getRootNode: () => null };
    assert.equal(translator.isSkippedElement(mockInput, true), false);
    assert.equal(translator.isSkippedElement(mockInput, false), true);

    const mockOptionNoVal = { nodeType: 1, tagName: 'OPTION', hasAttribute: () => false, closest: () => null, getRootNode: () => null };
    assert.equal(translator.isSkippedElement(mockOptionNoVal, false), true);

    const mockOptionWithVal = { nodeType: 1, tagName: 'OPTION', hasAttribute: (a) => a === 'value', closest: () => null, getRootNode: () => null };
    assert.equal(translator.isSkippedElement(mockOptionWithVal, false), false);

    const mockPlannerNode = {
      nodeType: 1,
      tagName: 'DIV',
      closest: (sel) => (sel.includes('planner-response-text') ? {} : null),
      getRootNode: () => null,
    };
    assert.equal(translator.isSkippedElement(mockPlannerNode, false), true);
    assert.equal(translator.isSkippedElement(mockPlannerNode, true), true);

    const mockLexicalNode = {
      nodeType: 1,
      tagName: 'SPAN',
      closest: (sel) => (sel.includes('data-lexical-editor') ? {} : null),
      getRootNode: () => null,
    };
    assert.equal(translator.isSkippedElement(mockLexicalNode, false), true);
    assert.equal(translator.isSkippedElement(mockLexicalNode, true), true);

    // 验证图标字体、文件树、路径面包屑与显式跳过属性隔离
    const mockGoogleIcon = { nodeType: 1, tagName: 'SPAN', className: 'google-symbols', closest: () => null, getRootNode: () => null };
    assert.equal(translator.isSkippedElement(mockGoogleIcon, false), true);
    const mockCodicon = { nodeType: 1, tagName: 'I', className: 'codicon codicon-gear', closest: () => null, getRootNode: () => null };
    assert.equal(translator.isSkippedElement(mockCodicon, false), true);
    const mockMaterialIcon = { nodeType: 1, tagName: 'SPAN', className: 'material-symbols-outlined', closest: () => null, getRootNode: () => null };
    assert.equal(translator.isSkippedElement(mockMaterialIcon, false), true);

    for (const selectorNeedle of ['role="treeitem"', 'File path breadcrumbs', 'data-ag-localization-skip']) {
      const mockSpecial = {
        nodeType: 1,
        tagName: 'DIV',
        closest: (sel) => (sel.includes(selectorNeedle) ? {} : null),
        getRootNode: () => null,
      };
      assert.equal(translator.isSkippedElement(mockSpecial, false), true);
    }

    // 验证左侧 Projects 列表里的用户文件夹名称不被翻译，但 Projects 标题与 Show All 控件正常翻译
    const projectHeading = { nodeType: 1, tagName: 'DIV', textContent: 'Projects', closest: (sel) => (sel.includes('aside') ? {} : null), getRootNode: () => null };
    projectHeading.contains = (t) => t === projectHeading;
    const projectFolder = { nodeType: 1, tagName: 'DIV', textContent: 'Downloads', closest: (sel) => (sel.includes('aside') ? {} : null), getRootNode: () => null };
    const projectShowAll = { nodeType: 1, tagName: 'BUTTON', textContent: 'Show All', closest: (sel) => (sel.includes('aside') ? {} : null), getRootNode: () => null };
    const projectSection = { nodeType: 1, tagName: 'SECTION', children: [projectHeading, projectFolder, projectShowAll], parentElement: null };
    projectHeading.parentElement = projectSection;
    projectFolder.parentElement = projectSection;
    projectShowAll.parentElement = projectSection;

    assert.equal(translator.isSkippedElement(projectFolder, false), true);
    assert.equal(translator.isSkippedElement(projectHeading, false), false);
    assert.equal(translator.isSkippedElement(projectShowAll, false), false);
  });

  // 4. 自包含合成 ASAR（含 unpacked + link 符号链接）往返与兼容性测试
  const synthAsar = path.join(tmpRoot, 'synthetic.asar');
  runTest('合成 ASAR（含 link 符号链接与 unpacked 条目）重写与完整性校验', () => {
    createSyntheticAsar(synthAsar);
    const v0 = verifyAsarArchive(synthAsar, { strictHashes: true });
    assert.equal(v0.ok, true);
    assert.equal(v0.unpackedFiles, 1);
    assert.equal(v0.symlinkFiles, 1);

    const stagedSynth = path.join(tmpRoot, 'synthetic.staged.asar');
    rebuildAsarWithOverrides(synthAsar, stagedSynth, {
      'dist/main.js': Buffer.from("'use strict';\nconsole.log('patched');\n", 'utf8'),
      'dist/extra.cjs': Buffer.from('module.exports = 1;\n', 'utf8'),
    });
    const v1 = verifyAsarArchive(stagedSynth, { strictHashes: true });
    assert.equal(v1.ok, true);
    assert.equal(v1.unpackedFiles, 1);
    assert.equal(v1.symlinkFiles, 1);
    assert.equal(
      readAsarFile(stagedSynth, 'dist/constants.js').toString('utf8'),
      "'use strict';\nexports.FLAG = 42;\n"
    );
  });

  // 5. 在隔离临时沙盒中选用官方原版 app.asar（若无本地安装则自动使用合成 ASAR，绝不改动真实安装目录！）
  const sandboxInstall = path.join(tmpRoot, 'install');
  const sandboxResources = path.join(sandboxInstall, 'resources');
  const sandboxData = path.join(tmpRoot, 'data');
  const sandboxAsar = path.join(sandboxResources, 'app.asar');
  fs.mkdirSync(sandboxResources, { recursive: true });

  let sourceOriginalAsar = null;
  let sourceVersion = '2.33.0';
  const realManifestPath = path.join(os.homedir(), '.antigravity-zh', 'manifest.json');
  if (fs.existsSync(realManifestPath)) {
    try {
      const m = JSON.parse(fs.readFileSync(realManifestPath, 'utf8'));
      const bak = Array.isArray(m.backups) ? m.backups.find((b) => b && b.backupPath && fs.existsSync(b.backupPath)) : null;
      if (bak) {
        sourceOriginalAsar = bak.backupPath;
      }
    } catch {}
  }
  if (!sourceOriginalAsar && fs.existsSync(REAL_ASAR)) {
    const tmpHdr = readAsarHeader(REAL_ASAR);
    const mainRel = JSON.parse(readAsarFile(REAL_ASAR, 'package.json').toString('utf8')).main || 'dist/main.js';
    if (!readAsarFile(REAL_ASAR, mainRel).toString('utf8').includes(PATCH_MARKER)) {
      sourceOriginalAsar = REAL_ASAR;
    }
    void tmpHdr;
  }
  if (!sourceOriginalAsar) {
    sourceOriginalAsar = synthAsar;
  } else if (fs.existsSync(REAL_VERSION_FILE)) {
    sourceVersion = fs.readFileSync(REAL_VERSION_FILE, 'utf8').trim() || sourceVersion;
  }

  fs.copyFileSync(sourceOriginalAsar, sandboxAsar);
  fs.writeFileSync(path.join(sandboxInstall, 'version'), sourceVersion, 'utf8');
  // 创建一个含禁用态官方 Fuse 的占位 exe（模拟当前官方桌面端）
  fs.writeFileSync(path.join(sandboxInstall, 'Antigravity.exe'), SAFE_DUMMY_EXE);

  const originalSha = sha256File(sandboxAsar);

  runTest('沙盒 ASAR 副本状态检查与完整性基线校验', () => {
    const hdr = readAsarHeader(sandboxAsar);
    assert.ok(hdr.header.files.dist, '应包含 dist 目录');
    const ver = verifyAsarArchive(sandboxAsar, { strictHashes: true });
    assert.equal(ver.ok, true);
    assert.ok(ver.verifiedHashes >= 3);
    const st0 = getStatus({
      installDir: sandboxInstall,
      dataDir: sandboxData,
      projectDir: PROJECT_DIR,
      skipProcessCheck: true,
    });
    assert.equal(st0.state, 'unpatched');
    assert.equal(st0.asarExists, true);
  });

  // 记录一个未修改参考文件的 SHA-256，确保重建后未改动文件字节完全一致
  const untouchedBefore = readAsarFile(sandboxAsar, 'dist/constants.js');

  runTest('沙盒中应用汉化补丁并验证先校验后替换、--data-dir 贯通与代码语法', () => {
    const res = patchAntigravity({
      installDir: sandboxInstall,
      dataDir: sandboxData,
      projectDir: PROJECT_DIR,
      skipProcessCheck: true,
    });
    assert.equal(res.action, 'patched');
    assert.equal(res.verifyRes.ok, true);

    const verAfter = verifyAsarArchive(sandboxAsar, { strictHashes: true });
    assert.equal(verAfter.ok, true);

    // 验证未改动文件字节级一致
    const untouchedAfter = readAsarFile(sandboxAsar, 'dist/constants.js');
    assert.equal(Buffer.compare(untouchedBefore, untouchedAfter), 0);

    // 验证自定义 --data-dir 已写进注入的 zh_loader.cjs 且语法正确
    const patchedMain = readAsarFile(sandboxAsar, 'dist/main.js').toString('utf8');
    assert.ok(patchedMain.includes(PATCH_MARKER), '主入口应包含补丁标记');
    const patchedLoaderBuf = readAsarFile(sandboxAsar, 'dist/zh_loader.cjs');
    const patchedLoaderStr = patchedLoaderBuf.toString('utf8');
    assert.ok(patchedLoaderStr.includes(JSON.stringify(sandboxData)), 'zh_loader.cjs 应嵌入传入的 --data-dir 路径');
    assert.equal(patchedLoaderStr.includes("'__AGY_ZH_EMBEDDED_DATA_DIR__'"), false);

    const tmpMain = path.join(tmpRoot, 'main_check.js');
    const tmpLoader = path.join(tmpRoot, 'zh_loader_check.cjs');
    fs.writeFileSync(tmpMain, patchedMain, 'utf8');
    fs.writeFileSync(tmpLoader, patchedLoaderBuf);
    execFileSync(process.execPath, ['--check', tmpMain], { stdio: 'pipe' });
    execFileSync(process.execPath, ['--check', tmpLoader], { stdio: 'pipe' });

    // 检查 custom.json 与 config.json 已被创建
    assert.ok(fs.existsSync(path.join(sandboxData, 'dicts', 'custom.json')));
    assert.ok(fs.existsSync(path.join(sandboxData, 'config.json')));
  });

  runTest('幂等性检查与用户自定义 custom.json 保留验证', () => {
    const customPath = path.join(sandboxData, 'dicts', 'custom.json');
    fs.writeFileSync(customPath, JSON.stringify({ 'Custom Key': '自定义译名' }), 'utf8');

    const res2 = patchAntigravity({
      installDir: sandboxInstall,
      dataDir: sandboxData,
      projectDir: PROJECT_DIR,
      skipProcessCheck: true,
    });
    assert.equal(res2.action, 'already-patched');
    const customAfter = JSON.parse(fs.readFileSync(customPath, 'utf8'));
    assert.equal(customAfter['Custom Key'], '自定义译名');
  });

  runTest('模拟官方自动更新覆盖 app.asar 后自动检测与重新适配', () => {
    createSyntheticAsar(sandboxAsar, '2.99.0');
    // 故意保留壳版本 44.9.1，验证以 app.asar 内 package.json 的 2.99.0 为准
    fs.writeFileSync(path.join(sandboxInstall, 'version'), '44.9.1', 'utf8');

    const st = getStatus({
      installDir: sandboxInstall,
      dataDir: sandboxData,
      projectDir: PROJECT_DIR,
      skipProcessCheck: true,
    });
    assert.equal(st.state, 'needs-repatch');
    assert.equal(st.version, '2.99.0');

    const repatch = patchAntigravity({
      installDir: sandboxInstall,
      dataDir: sandboxData,
      projectDir: PROJECT_DIR,
      skipProcessCheck: true,
    });
    assert.equal(repatch.action, 'patched');
    assert.equal(repatch.version, '2.99.0');
    assert.ok(path.basename(repatch.backupPath).startsWith('app.asar.2.99.0.'));
  });

  runTest('Electron ASAR Fuse 安全闭环测试（启用/缺失/无Fuse/截断/未知位全部中止，禁用放行）', () => {
    const sentinel = OFFICIAL_FUSE_SENTINEL;
    const lockedExe = path.join(sandboxInstall, 'Antigravity.exe');

    // 0) 无 Fuse 标志位 -> safe: false 且 patchAntigravity 拒绝改写
    fs.writeFileSync(lockedExe, Buffer.from('MZ-dummy-exe'));
    const noFuseRes = checkElectronFuses(lockedExe);
    assert.equal(noFuseRes.found, false);
    assert.equal(noFuseRes.safe, false);
    assert.equal(noFuseRes.reason, 'no-fuse-wire');
    fs.copyFileSync(sourceOriginalAsar, sandboxAsar);
    assert.throws(
      () =>
        patchAntigravity({
          installDir: sandboxInstall,
          dataDir: sandboxData,
          projectDir: PROJECT_DIR,
          skipProcessCheck: true,
        }),
      (err) => err && err.code === 'FUSE_BLOCKED'
    );
    assert.equal(sha256File(sandboxAsar), originalSha);

    // 0b) 旧的错误哨兵不再误匹配，同样严格中止
    const wrongSentinel = Buffer.from('dL7pKGdnNz796PbbjQWNnH4m43547281', 'ascii');
    fs.writeFileSync(lockedExe, Buffer.concat([Buffer.from('MZ'), wrongSentinel, Buffer.from([1, 8, 0x30, 0x30, 0x30, 0x30, 0x31, 0x30, 0x30, 0x30])]));
    const wrongRes = checkElectronFuses(lockedExe);
    assert.equal(wrongRes.found, false);
    assert.equal(wrongRes.safe, false);
    assert.equal(wrongRes.reason, 'no-fuse-wire');

    // 0c) 真实 9 位 Fuse 序列（101100011，index 4 = '0'）识别为 disabled 且可放行
    fs.writeFileSync(lockedExe, Buffer.concat([Buffer.from('MZ'), sentinel, Buffer.from([1, 9]), Buffer.from('101100011', 'ascii')]));
    const realShapeRes = checkElectronFuses(lockedExe);
    assert.equal(realShapeRes.found, true);
    assert.equal(realShapeRes.count, 9);
    assert.equal(realShapeRes.safe, true);
    assert.equal(realShapeRes.reason, 'fuse-disabled');

    // 1) EXE 不存在 -> safe: false
    fs.rmSync(lockedExe, { force: true });
    const missingRes = checkElectronFuses(lockedExe);
    assert.equal(missingRes.safe, false);
    assert.equal(missingRes.reason, 'exe-not-found');

    // 2) Fuse 头部截断 -> safe: false
    fs.writeFileSync(lockedExe, Buffer.concat([Buffer.from('MZ'), sentinel, Buffer.from([1, 8, 0x30])]));
    const invalidRes = checkElectronFuses(lockedExe);
    assert.equal(invalidRes.safe, false);
    assert.equal(invalidRes.reason, 'fuse-header-invalid');

    // 3) Fuse 状态未知字符 'X' -> safe: false
    fs.writeFileSync(lockedExe, Buffer.concat([Buffer.from('MZ'), sentinel, Buffer.from([1, 8, 0x30, 0x30, 0x30, 0x30, 0x58, 0x30, 0x30, 0x30])]));
    const unknownRes = checkElectronFuses(lockedExe);
    assert.equal(unknownRes.safe, false);
    assert.equal(unknownRes.reason, 'fuse-unknown-state');

    // 4) Fuse index 4 = '0' (禁用) -> safe: true
    fs.writeFileSync(lockedExe, Buffer.concat([Buffer.from('MZ'), sentinel, Buffer.from([1, 8, 0x30, 0x30, 0x30, 0x30, 0x30, 0x30, 0x30, 0x30])]));
    const disabledRes = checkElectronFuses(lockedExe);
    assert.equal(disabledRes.safe, true);
    assert.equal(disabledRes.reason, 'fuse-disabled');

    // 5) Fuse index 4 = '1' (启用) -> safe: false 且 patchAntigravity 拒绝改写
    const fuseBytes = Buffer.from([1, 8, 0x30, 0x30, 0x30, 0x30, 0x31, 0x31, 0x30, 0x30]);
    fs.writeFileSync(lockedExe, Buffer.concat([Buffer.from('MZ'), sentinel, fuseBytes]));

    const fuseRes = checkElectronFuses(lockedExe);
    assert.equal(fuseRes.found, true);
    assert.equal(fuseRes.asarIntegrityEnabled, true);
    assert.equal(fuseRes.safe, false);
    assert.equal(fuseRes.reason, 'fuse-enabled');

    fs.copyFileSync(sourceOriginalAsar, sandboxAsar);
    assert.throws(
      () =>
        patchAntigravity({
          installDir: sandboxInstall,
          dataDir: sandboxData,
          projectDir: PROJECT_DIR,
          skipProcessCheck: true,
        }),
      (err) => err && err.code === 'FUSE_BLOCKED'
    );
    assert.equal(sha256File(sandboxAsar), originalSha);

    // 恢复含禁用态 Fuse 的占位 exe 以继续还原测试
    fs.writeFileSync(lockedExe, SAFE_DUMMY_EXE);
  });

  runTest('无损还原为官方原版 app.asar（SHA-256 逐字节一致）', () => {
    // 先重新针对当前版本打回补丁，再还原
    fs.writeFileSync(path.join(sandboxInstall, 'version'), '2.99.0', 'utf8');
    patchAntigravity({
      installDir: sandboxInstall,
      dataDir: sandboxData,
      projectDir: PROJECT_DIR,
      skipProcessCheck: true,
    });
    const restoreRes = restoreAntigravity({
      installDir: sandboxInstall,
      dataDir: sandboxData,
      projectDir: PROJECT_DIR,
      skipProcessCheck: true,
    });
    assert.equal(restoreRes.action, 'restored');
    assert.equal(sha256File(sandboxAsar), originalSha);
  });

  runTest('同版本多份安装共享备份目录：按补丁哈希还原，拒绝未知文件及损坏的备份', () => {
    const dataDir = path.join(tmpRoot, 'shared-data');
    const installs = ['first', 'second'].map((name) => {
      const installDir = path.join(tmpRoot, name);
      const asar = path.join(installDir, 'resources', 'app.asar');
      fs.mkdirSync(path.dirname(asar), { recursive: true });
      fs.writeFileSync(path.join(installDir, 'Antigravity.exe'), SAFE_DUMMY_EXE);
      createSyntheticAsar(asar, '2.33.0', { name });
      const opts = { installDir, dataDir, skipProcessCheck: true };
      const original = sha256File(asar);
      const { backupPath } = patchAntigravity(opts);
      return { opts, asar, original, backupPath };
    });
    for (const { opts, asar, original } of installs) {
      restoreAntigravity(opts);
      assert.equal(sha256File(asar), original);
    }
    const [first, second] = installs;
    // 模拟升级前的 manifest：对应关系只在 lastPatched 中。
    patchAntigravity(first.opts);
    const manifestPath = path.join(dataDir, 'manifest.json');
    const legacy = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    for (const backup of legacy.backups) delete backup.patchedSha256s;
    fs.writeFileSync(manifestPath, JSON.stringify(legacy));
    assert.equal(restoreAntigravity(first.opts).restoredSha256, first.original);
    fs.writeFileSync(first.backupPath, 'broken');
    assert.throws(() => patchAntigravity(first.opts), /备份文件校验失败/);
    assert.equal(sha256File(first.asar), first.original);
    patchAntigravity(second.opts);
    fs.appendFileSync(second.asar, 'unknown');
    const modified = sha256File(second.asar);
    assert.throws(() => restoreAntigravity(second.opts), /无法安全还原/);
    assert.equal(sha256File(second.asar), modified);
  });

  runTest('进程识别可区分桌面主进程与独立 sidecar_sdk 工作进程（且排除自身 PID）', () => {
    const onlySidecars = classifyAntigravityProcesses(
      [
        {
          pid: 1001,
          commandLine: '"C:\\Users\\User\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe" --import=file:///C:/Users/User/.gemini/antigravity/lib/node_modules/sidecar_sdk/register_loader.js main.mjs',
        },
        {
          pid: 1002,
          commandLine: '"C:\\Users\\User\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe" --import=file:///C:/Users/User/.gemini/antigravity/lib/node_modules/sidecar_sdk/register_loader.js main.mjs',
        },
        {
          pid: 9999,
          commandLine: '"C:\\Users\\User\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe" "C:\\path\\to\\custom-dir\\cli.mjs" patch',
        },
        {
          pid: 9998,
          commandLine: 'node "D:\\zh\\cli.mjs" status',
        },
      ],
      9999
    );
    assert.equal(onlySidecars.running, false);
    assert.deepEqual(onlySidecars.pids, []);
    assert.deepEqual(onlySidecars.sidecarPids, [1001, 1002, 9998]);
    assert.equal(sanitizeVersionForFilename('2.34/0:bad*'), '2.34_0_bad');

    const mixed = classifyAntigravityProcesses(
      [
        {
          pid: 2001,
          commandLine: '"C:\\Users\\User\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe"',
        },
        {
          pid: 2002,
          commandLine: '"C:\\Users\\User\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe" --type=renderer --app-path="...\\app.asar"',
        },
        {
          pid: 2003,
          commandLine: '"C:\\Users\\User\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe" --import=file:///C:/.../sidecar_sdk/register_loader.js main.mjs',
        },
      ],
      8888
    );
    assert.equal(mixed.running, true);
    assert.deepEqual(mixed.pids, [2001, 2002]);
    assert.deepEqual(mixed.sidecarPids, [2003]);
  });

  runTest('Windows 批处理脚本编码格式（无 BOM + CRLF）与 cmd.exe/GUI 回退执行验证', () => {
    const batFiles = fs.readdirSync(PROJECT_DIR).filter((f) => f.endsWith('.bat'));
    assert.ok(batFiles.length >= 7, '应至少包含 7 个 .bat 脚本');
    for (const f of batFiles) {
      const buf = fs.readFileSync(path.join(PROJECT_DIR, f));
      const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
      assert.equal(hasBom, false, `${f} 不得包含 UTF-8 BOM`);
      const text = buf.toString('utf8');
      assert.ok(text.includes('\r\n'), `${f} 必须使用 Windows CRLF (\\r\\n) 换行符`);
      const loneLf = text.replace(/\r\n/g, '').includes('\n');
      assert.equal(loneLf, false, `${f} 不得包含孤立的 Unix LF (\\n) 换行符`);
    }

    const runBatText = fs.readFileSync(path.join(PROJECT_DIR, '_run.bat'), 'utf8');
    assert.ok(runBatText.includes('type "%AGY_TMP_LOG%"'), '_run.bat 应包含 Electron GUI 日志回显逻辑');
    assert.equal(/if\s+%errorlevel%==0\s*\(/i.test(runBatText), false, '_run.bat 不应使用括号块内的 %errorlevel% 判断');

    const launchBatText = fs.readFileSync(path.join(PROJECT_DIR, 'launch-zh.bat'), 'utf8');
    assert.equal(launchBatText.split('check-update --or-unpatched --notify').length, 3, 'launch-zh.bat 两种运行方式都应在客户端未退出时提示');
    assert.ok(launchBatText.includes('--or-unpatched'), 'launch-zh.bat 应传 --or-unpatched 以支持新用户首次自动打补丁');
    assert.ok(launchBatText.includes('sync-release-dicts --background'), 'launch-zh.bat 应调用 sync-release-dicts --background 异步检查词库更新');
    assert.ok(launchBatText.includes('launch.log'), 'launch-zh.bat 应在重打失败时记录 launch.log 便于排查');
    assert.equal(/if\s+defined\s+ANTIGRAVITY_INSTALL_DIR\s*\(/i.test(launchBatText), false, 'launch-zh.bat 不应包含路径括号块');

    if (process.platform === 'win32') {
      const baseEnv = { ...process.env, AGY_ZH_NO_PAUSE: '1' };
      delete baseEnv.AGY_ZH_FORCE_ELECTRON;
      const out = execFileSync(
        'cmd.exe',
        ['/c', 'status.bat', '--install-dir', sandboxInstall, '--data-dir', sandboxData],
        { cwd: PROJECT_DIR, env: baseEnv, encoding: 'utf8' }
      );
      assert.ok(out.includes('Antigravity 2.0 汉化补丁状态'), `status.bat 输出异常: ${out}`);

      const realExe = path.join(REAL_INSTALL_DIR, 'Antigravity.exe');
      if (fs.existsSync(realExe)) {
        const electronOut = execFileSync(
          'cmd.exe',
          ['/c', 'status.bat', '--install-dir', sandboxInstall, '--data-dir', sandboxData],
          { cwd: PROJECT_DIR, env: { ...baseEnv, AGY_ZH_FORCE_ELECTRON: '1' }, encoding: 'utf8' }
        );
        assert.ok(
          electronOut.includes('Antigravity 2.0 汉化补丁状态'),
          `Electron 回退回显异常: ${electronOut}`
        );
      }
    }
  });

  if (process.platform === 'win32') {
    runTest('桌面快捷方式指向启动脚本，支持中文和空格且不覆盖已有链接', () => {
      // 中文和西文代码页都不能完整表示这两个路径，不能依赖系统默认 ANSI 编码。
      const desktop = path.join(tmpRoot, '模拟桌面 & Test 🌐');
      const toolDir = path.join(tmpRoot, '汉化工具 & Test 🌐');
      fs.mkdirSync(desktop);
      fs.mkdirSync(path.join(toolDir, 'lib'), { recursive: true });
      for (const name of ['create-shortcut.bat', 'launch-zh.bat', 'lib/Shortcut.cs']) {
        fs.copyFileSync(path.join(PROJECT_DIR, name), path.join(toolDir, name));
      }
      const env = { ...process.env, AGY_ZH_NO_PAUSE: '1', AGY_ZH_SHORTCUT_DIR: desktop };
      const create = () => execFileSync('cmd.exe', ['/d', '/c', 'create-shortcut.bat'], {
        cwd: toolDir, env, encoding: 'utf8', stdio: 'pipe',
      });
      create();
      const link = path.join(desktop, 'Antigravity 中文版.lnk');
      assert.deepEqual(fs.readdirSync(desktop), [path.basename(link)]);
      const target = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '$ErrorActionPreference = "Stop"; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false);',
        '$folder = (New-Object -ComObject Shell.Application).NameSpace($env:AGY_ZH_SHORTCUT_DIR);',
        '$folder.ParseName($env:TEST_LINK_NAME).GetLink.Path',
      ], { env: { ...env, TEST_LINK_NAME: path.basename(link) }, encoding: 'utf8' });
      // Windows Shell 会展开 TEMP 中的 8.3 短路径。比较卷号和文件 ID，而不是路径拼写。
      const fileId = (file) => {
        const { dev, ino } = fs.statSync(file, { bigint: true });
        return { dev, ino };
      };
      assert.deepEqual(fileId(target.trim()), fileId(path.join(toolDir, 'launch-zh.bat')));
      fs.writeFileSync(link, 'existing shortcut');
      assert.throws(create);
      assert.equal(fs.readFileSync(link, 'utf8'), 'existing shortcut');
    });
  }

  runTest('边界安全与健壮性回归测试（BOM/shebang/minified/.cjs、原型污染、ASAR槽位、CLI参数、用户热切换锁定）', () => {
    // 1) injectHookIntoMain 兼容 BOM + shebang + 压缩无换行 'use strict';
    const rawMinified = "\uFEFF#!/usr/bin/env node\n'use strict';var x=1;";
    const hookedMin = injectHookIntoMain(rawMinified, false);
    assert.equal(hookedMin.startsWith('\uFEFF#!/usr/bin/env node\n\'use strict\';\n'), true);
    assert.ok(hookedMin.includes(`${PATCH_MARKER} try { require('./zh_loader.cjs'); }`));
    assert.ok(hookedMin.endsWith('\nvar x=1;'));
    new vm.Script(hookedMin.replace(/^\uFEFF/, '').replace(/^#![^\n]*\n/, ''));

    // type: module + main: dist/main.cjs 必须识别为 CommonJS require
    const cjsInstall = path.join(tmpRoot, 'cjs-install');
    const cjsData = path.join(tmpRoot, 'cjs-data');
    const cjsAsar = path.join(cjsInstall, 'resources', 'app.asar');
    createSyntheticAsar(cjsAsar, '2.35.0', { type: 'module', main: 'dist/main.cjs' });
    fs.writeFileSync(path.join(cjsInstall, 'Antigravity.exe'), SAFE_DUMMY_EXE);
    const cjsPatch = patchAntigravity({ installDir: cjsInstall, dataDir: cjsData, projectDir: PROJECT_DIR, skipProcessCheck: true });
    assert.equal(cjsPatch.action, 'patched');
    const patchedCjsMain = readAsarFile(cjsAsar, 'dist/main.cjs').toString('utf8');
    assert.ok(patchedCjsMain.includes("require('./zh_loader.cjs')"));
    assert.equal(patchedCjsMain.includes("await import('./zh_loader.cjs')"), false);

    // 2) sanitizeCommunityEntries 抗原型污染
    const protoPayload = JSON.parse('{"__proto__":"坏","constructor":"坏","prototype":"坏","Valid Button":"有效按钮"}');
    const protoClean = sanitizeCommunityEntries(protoPayload);
    assert.equal(Object.getPrototypeOf(protoClean.entries), null);
    assert.equal(Object.prototype.hasOwnProperty.call(protoClean.entries, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(protoClean.entries, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(protoClean.entries, 'prototype'), false);
    assert.equal(protoClean.entries['Valid Button'], '有效按钮');

    // 3) ASAR ensureFileSlot 防非法段与目录冲突
    assert.throws(
      () => rebuildAsarWithOverrides(synthAsar, path.join(tmpRoot, 'bad1.asar'), { 'dist/__proto__/evil.js': Buffer.from('x') }),
      /非法段/
    );
    assert.throws(
      () => rebuildAsarWithOverrides(synthAsar, path.join(tmpRoot, 'bad2.asar'), { dist: Buffer.from('x') }),
      /目录/
    );
    assert.throws(
      () => rebuildAsarWithOverrides(synthAsar, path.join(tmpRoot, 'bad3.asar'), { 'package.json/sub.js': Buffer.from('x') }),
      /并非目录/
    );

    // 4) CLI 严格参数校验与 --or-unpatched 退出码协议
    const cliEnv = { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
    const runCliStatus = (args) => {
      try {
        execFileSync(process.execPath, [path.join(PROJECT_DIR, 'cli.mjs'), ...args], {
          cwd: PROJECT_DIR,
          env: cliEnv,
          stdio: 'pipe',
          encoding: 'utf8',
        });
        return 0;
      } catch (err) {
        return typeof err.status === 'number' ? err.status : 1;
      }
    };
    assert.equal(runCliStatus(['status', '--all-source']), 1);
    assert.equal(runCliStatus(['status', '--install-dir']), 1);
    assert.equal(runCliStatus(['status', '--install-dir', '--data-dir', cjsData]), 1);

    const unpatchedInstall = path.join(tmpRoot, 'cli-unpatched');
    const unpatchedData = path.join(tmpRoot, 'cli-unpatched-data');
    createSyntheticAsar(path.join(unpatchedInstall, 'resources', 'app.asar'), '2.35.0');
    fs.writeFileSync(path.join(unpatchedInstall, 'Antigravity.exe'), SAFE_DUMMY_EXE);
    assert.equal(runCliStatus(['check-update', '--install-dir', unpatchedInstall, '--data-dir', unpatchedData]), 0);
    assert.equal(runCliStatus(['check-update', '--or-unpatched', '--install-dir', unpatchedInstall, '--data-dir', unpatchedData]), 2);

    // 5) dom_translator 兼容 module.exports 共存与 Ctrl+Alt+L 手动切换锁定不被二次注入覆盖
    const dtCode = fs.readFileSync(path.join(PROJECT_DIR, 'runtime', 'dom_translator.js'), 'utf8');
    let keydownCb = null;
    const fakeDocEl = { nodeType: 1, tagName: 'DIV', closest: () => null, getRootNode: () => null, getAttribute: () => null };
    const fakeWin = {
      electronNative: {},
      addEventListener: (ev, cb) => {
        if (ev === 'keydown') keydownCb = cb;
      },
    };
    const fakeDoc = {
      documentElement: fakeDocEl,
      createTreeWalker: () => ({ nextNode: () => null }),
      getElementById: () => null,
      createElement: () => ({ setAttribute: () => {}, style: {}, remove: () => {}, isConnected: false }),
    };
    function FakeMutationObserver() {
      this.observe = () => {};
    }
    const sandboxGlobal = {
      module: { exports: {} },
      exports: {},
      window: fakeWin,
      document: fakeDoc,
      MutationObserver: FakeMutationObserver,
      Set,
      Map,
      WeakMap,
      RegExp,
      setTimeout: () => 1,
      Object,
    };
    sandboxGlobal.exports = sandboxGlobal.module.exports;
    sandboxGlobal.globalThis = sandboxGlobal;
    vm.runInNewContext(dtCode, sandboxGlobal);
    assert.equal(typeof sandboxGlobal.__AGY_ZH_TRANSLATOR__, 'object');
    assert.equal(typeof sandboxGlobal.module.exports.installDomTranslator, 'function');

    sandboxGlobal.__AGY_ZH_TRANSLATOR__.installDomTranslator({ enabled: true, exact: { Foo: '福' }, regexRules: [] });
    assert.equal(fakeWin.__AGY_ZH_STATE__.enabled, true);
    assert.ok(typeof keydownCb === 'function');
    keydownCb({ ctrlKey: true, altKey: true, shiftKey: false, key: 'l', preventDefault: () => {} });
    assert.equal(fakeWin.__AGY_ZH_STATE__.enabled, false);
    assert.equal(fakeWin.__AGY_ZH_STATE__.userToggled, true);
    // 二次注入时 payload.enabled=true 不得覆盖用户手动关闭的英文模式
    sandboxGlobal.__AGY_ZH_TRANSLATOR__.installDomTranslator({ enabled: true, exact: { Foo: '福' }, regexRules: [] });
    assert.equal(fakeWin.__AGY_ZH_STATE__.enabled, false);
  });

  // 14. 测试 ZIP 内存安全解压（Zip-Slip/custom.json 过滤、STORE/DEFLATE）与 Release 自动同步闭环
  {
    const buildTestZipBuffer = (items) => {
      const crc32 = (buf) => {
        let crc = 0xffffffff;
        for (let i = 0; i < buf.length; i++) {
          crc ^= buf[i];
          for (let j = 0; j < 8; j++) {
            crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
          }
        }
        return (crc ^ 0xffffffff) >>> 0;
      };
      const localParts = [];
      const cdParts = [];
      let offset = 0;
      for (const item of items) {
        const nameBuf = Buffer.from(item.name, 'utf8');
        const raw = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data, 'utf8');
        const method = item.deflate ? 8 : 0;
        const comp = item.deflate ? zlib.deflateRawSync(raw) : raw;
        const crc = crc32(raw);

        const lf = Buffer.alloc(30 + nameBuf.length);
        lf.writeUInt32LE(0x04034b50, 0);
        lf.writeUInt16LE(20, 4);
        lf.writeUInt16LE(0, 6);
        lf.writeUInt16LE(method, 8);
        lf.writeUInt32LE(crc, 14);
        lf.writeUInt32LE(comp.length, 18);
        lf.writeUInt32LE(raw.length, 22);
        lf.writeUInt16LE(nameBuf.length, 26);
        nameBuf.copy(lf, 30);

        const cd = Buffer.alloc(46 + nameBuf.length);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(0, 8);
        cd.writeUInt16LE(method, 10);
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(comp.length, 20);
        cd.writeUInt32LE(raw.length, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt32LE(offset, 42);
        nameBuf.copy(cd, 46);

        localParts.push(lf, comp);
        cdParts.push(cd);
        offset += lf.length + comp.length;
      }
      const cdBuf = Buffer.concat(cdParts);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(items.length, 8);
      eocd.writeUInt16LE(items.length, 10);
      eocd.writeUInt32LE(cdBuf.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...localParts, cdBuf, eocd]);
    };

    let zipPayload = buildTestZipBuffer([
      { name: 'dicts/00_community_zh.json', data: JSON.stringify({ 'Clone from Remote': '从远程克隆' }), deflate: true },
      { name: 'dicts\\regex_rules.json', data: JSON.stringify([{ pattern: '^(\\d+) turns?$', replace: '$1 个轮次' }]), deflate: false },
      { name: 'dicts/custom.json', data: JSON.stringify({ MyKey: '恶意覆盖' }), deflate: true },
      { name: 'dicts/Custom.json', data: '{}', deflate: false },
      { name: 'dicts/../escape.json', data: JSON.stringify({ Bad: '坏' }), deflate: false },
      { name: '../../evil.json', data: JSON.stringify({ Bad: '坏' }), deflate: false },
      { name: 'lib/evil.js', data: 'throw new Error("x")', deflate: false },
    ]);

    const extracted = extractDictsFromZipBuffer(zipPayload);
    assert.deepEqual(Object.keys(extracted).sort(), ['00_community_zh.json', 'regex_rules.json']);
    assert.equal(JSON.parse(extracted['00_community_zh.json'])['Clone from Remote'], '从远程克隆');

    let downloadHits = 0;
    let releaseInfo = null;
    let checksums = null;
    const server = http.createServer((req, res) => {
      if (req.url === '/test-owner/test-repo/releases/latest') {
        res.statusCode = 302;
        res.setHeader('Location', '/test-owner/test-repo/releases/tag/v9.9.9');
        res.end();
        return;
      }
      if (req.url === '/test-owner/test-repo/releases/tag/v9.9.9') {
        res.statusCode = 200;
        res.end('ok');
        return;
      }
      if (req.url === '/test-owner/test-repo/releases/download/v9.9.9/antigravity-zh-patch-win.zip') {
        downloadHits++;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Length', String(zipPayload.length));
        res.end(zipPayload);
        return;
      }
      const extra = {
        '/repos/test-owner/test-repo/releases/tags/v9.9.9': releaseInfo,
        '/test-owner/test-repo/releases/download/v9.9.9/SHA256SUMS.txt': checksums,
      }[req.url];
      if (extra) {
        res.end(extra);
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      const resolvedTag = await resolveLatestReleaseTag({ repo: 'test-owner/test-repo', baseUrl, apiBaseUrl: baseUrl });
      assert.equal(resolvedTag, 'v9.9.9');

      const relDataDir = path.join(tmpRoot, 'release-sync-data');
      fs.mkdirSync(path.join(relDataDir, 'dicts'), { recursive: true });
      fs.writeFileSync(path.join(relDataDir, 'dicts', '00_community_zh.json'), JSON.stringify({ OldKey: '旧词条' }), 'utf8');
      fs.writeFileSync(path.join(relDataDir, 'dicts', 'custom.json'), JSON.stringify({ MyKey: '我的译名' }), 'utf8');
      fs.writeFileSync(path.join(relDataDir, 'config.json'), JSON.stringify({ enabled: true, autoUpdateDicts: true }), 'utf8');

      // 1) 首次同步：下载 zip 并安全更新，保留 custom.json 与备份旧版
      const sync1 = await syncDictsFromRelease({
        dataDir: relDataDir,
        repo: 'test-owner/test-repo',
        baseUrl,
        apiBaseUrl: baseUrl,
      });
      assert.equal(sync1.action, 'updated');
      assert.equal(sync1.tag, 'v9.9.9');
      assert.equal(downloadHits, 1);
      assert.equal(JSON.parse(fs.readFileSync(path.join(relDataDir, 'dicts', 'custom.json'), 'utf8')).MyKey, '我的译名');
      assert.ok(fs.existsSync(path.join(relDataDir, 'backups', '00_community_zh.prev.json')));
      assert.equal(JSON.parse(fs.readFileSync(path.join(relDataDir, 'dicts', '00_community_zh.json'), 'utf8'))['Clone from Remote'], '从远程克隆');

      // 2) 24 小时冷却期内不访问网络
      const sync2 = await syncDictsFromRelease({
        dataDir: relDataDir,
        repo: 'test-owner/test-repo',
        baseUrl,
        apiBaseUrl: baseUrl,
      });
      assert.equal(sync2.action, 'cooldown');
      const communityFile = path.join(relDataDir, 'dicts', '00_community_zh.json');
      const installedHash = sha256File(communityFile);
      syncRuntimeAndDicts({ dataDir: relDataDir });
      assert.equal(sha256File(communityFile), installedHash, '重打不能把新版词库覆盖成随包旧版');
      assert.ok(fs.existsSync(path.join(relDataDir, 'dicts', 'common.json')));
      assert.equal(downloadHits, 1);

      // 3) 冷却归零但同版本 -> up-to-date，不重复下载 zip
      const sync3 = await syncDictsFromRelease({
        dataDir: relDataDir,
        repo: 'test-owner/test-repo',
        baseUrl,
        apiBaseUrl: baseUrl,
        cooldownHours: 0,
      });
      assert.equal(sync3.action, 'up-to-date');
      assert.equal(downloadHits, 1);

      // 同版本但文件被修改或缺失时，应在冷却结束后自动修复。
      const refresh = () => syncDictsFromRelease({
        dataDir: relDataDir, repo: 'test-owner/test-repo', baseUrl, apiBaseUrl: baseUrl, cooldownHours: 0,
      });
      fs.writeFileSync(communityFile, '{}');
      assert.equal((await refresh()).action, 'updated');
      assert.equal(sha256File(communityFile), installedHash);
      fs.unlinkSync(communityFile);
      assert.equal((await refresh()).action, 'updated');
      assert.equal(sha256File(communityFile), installedHash);
      assert.equal(JSON.parse(fs.readFileSync(path.join(relDataDir, 'dicts', 'custom.json'), 'utf8')).MyKey, '我的译名');
      assert.equal(downloadHits, 3);

      fs.writeFileSync(communityFile, '{"Manual":"个人扩展"}');
      rememberCommunityUpdate(relDataDir);
      syncRuntimeAndDicts({ dataDir: relDataDir });
      assert.equal((await refresh()).action, 'up-to-date');
      assert.equal(JSON.parse(fs.readFileSync(communityFile, 'utf8')).Manual, '个人扩展');
      const statePath = path.join(relDataDir, 'release_sync_state.json');
      const manualState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      delete manualState.appliedTag;
      fs.writeFileSync(statePath, JSON.stringify(manualState));
      await refresh();
      assert.equal(JSON.parse(fs.readFileSync(communityFile, 'utf8')).Manual, '个人扩展');
      assert.equal((await refresh()).action, 'up-to-date');
      fs.writeFileSync(statePath, JSON.stringify({ appliedTag: 'v9.10.0', updatedFiles: ['00_community_zh.json'] }));
      syncRuntimeAndDicts({ dataDir: relDataDir });
      assert.equal((await refresh()).action, 'older-release');
      assert.equal(JSON.parse(fs.readFileSync(communityFile, 'utf8')).Manual, '个人扩展');

      // 4) 关闭 autoUpdateDicts -> disabled
      fs.writeFileSync(path.join(relDataDir, 'config.json'), JSON.stringify({ enabled: true, autoUpdateDicts: false }), 'utf8');
      const chkDisabled = shouldCheckReleaseSync({ dataDir: relDataDir });
      assert.equal(chkDisabled.shouldCheck, false);
      assert.equal(chkDisabled.reason, 'disabled');
      const sync4 = await syncDictsFromRelease({
        dataDir: relDataDir,
        repo: 'test-owner/test-repo',
        baseUrl,
        apiBaseUrl: baseUrl,
        cooldownHours: 0,
      });
      assert.equal(sync4.action, 'disabled');
      assert.equal(downloadHits, 4);

      // 5) SHA-256 校验：API digest 优先，其次 SHA256SUMS.txt；不一致时不改动词典，缺失时降级
      assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).verified, undefined);
      assert.equal(sync1.verified, false);
      const zipSha = crypto.createHash('sha256').update(zipPayload).digest('hex');
      const syncWith = async (name) => {
        const dataDir = path.join(tmpRoot, `release-verify-${name}`);
        const res = await syncDictsFromRelease({ dataDir, repo: 'test-owner/test-repo', baseUrl, apiBaseUrl: baseUrl });
        return { res, dataDir };
      };
      const assetName = 'antigravity-zh-patch-win.zip';
      releaseInfo = JSON.stringify({ assets: [{ name: assetName, digest: `sha256:${zipSha}` }] });
      checksums = `${'0'.repeat(64)}  ${assetName}\n`;
      assert.equal((await syncWith('api')).res.verified, true);
      releaseInfo = JSON.stringify({ assets: [{ name: assetName, digest: null }] });
      checksums = `${zipSha}  ${assetName}\n`;
      assert.equal((await syncWith('sums')).res.verified, true);
      checksums = `${'0'.repeat(64)}  ${assetName}\n`;
      await assert.rejects(syncWith('mismatch'), /SHA-256 校验失败/);
      assert.equal(fs.existsSync(path.join(tmpRoot, 'release-verify-mismatch', 'dicts')), false);

      // 6) 工具新版提示：脚本有变化才提示，仅词库变化或换行符不同不提示
      assert.equal(sync1.toolUpdate, 'v9.9.9');
      assert.equal(readToolUpdate(path.join(tmpRoot, 'release-verify-api'), '1.0.0'), 'v9.9.9');
      assert.equal(readToolUpdate(path.join(tmpRoot, 'release-verify-api'), '9.9.9'), null);
      const toolFiles = ['', 'lib/', 'runtime/'].flatMap((dir) =>
        fs.readdirSync(path.join(PROJECT_DIR, dir)).filter((n) => dir || n === 'cli.mjs' || n.endsWith('.bat')).map((n) => dir + n)
      );
      checksums = null;
      zipPayload = buildTestZipBuffer([
        { name: 'dicts/common.json', data: JSON.stringify({ 'Only dict': '仅词库' }), deflate: true },
        ...toolFiles.map((name) => ({
          name,
          data: fs.readFileSync(path.join(PROJECT_DIR, name), 'utf8').replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'),
          deflate: true,
        })),
      ]);
      const dictOnly = await syncWith('dict-only');
      assert.equal(dictOnly.res.action, 'updated');
      assert.equal(dictOnly.res.toolUpdate, null);

      // 升级补丁时保留合并过扩展来源的词库
      fs.writeFileSync(statePath, '{}');
      fs.writeFileSync(path.join(relDataDir, 'config.json'), JSON.stringify({ autoUpdateIncludeAllSources: true }), 'utf8');
      syncRuntimeAndDicts({ dataDir: relDataDir });
      assert.equal(JSON.parse(fs.readFileSync(communityFile, 'utf8')).Manual, '个人扩展');
      console.log('[PASS] GitHub Release 词库内存解压校验、24 小时冷却与安全更新闭环验证');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  runTest('加载器自动升级与原版备份清理策略验证', () => {
    const upgInstall = path.join(tmpRoot, 'loader-upg-install');
    const upgData = path.join(tmpRoot, 'loader-upg-data');
    const upgProj = path.join(tmpRoot, 'loader-upg-proj');
    const upgAsar = path.join(upgInstall, 'resources', 'app.asar');
    createSyntheticAsar(upgAsar, '2.42.0');
    fs.writeFileSync(path.join(upgInstall, 'Antigravity.exe'), SAFE_DUMMY_EXE);
    const origSha = sha256File(upgAsar);

    // 拷贝一份临时项目目录，用于模拟 zh_loader.cjs 升级
    fs.cpSync(path.join(PROJECT_DIR, 'lib'), path.join(upgProj, 'lib'), { recursive: true });
    fs.cpSync(path.join(PROJECT_DIR, 'runtime'), path.join(upgProj, 'runtime'), { recursive: true });
    fs.cpSync(path.join(PROJECT_DIR, 'dicts'), path.join(upgProj, 'dicts'), { recursive: true });

    const first = patchAntigravity({ installDir: upgInstall, dataDir: upgData, projectDir: upgProj, skipProcessCheck: true });
    assert.equal(first.action, 'patched');

    // 改动 zh_loader.cjs 模拟新版补丁工具
    const loaderFile = path.join(upgProj, 'lib', 'zh_loader.cjs');
    fs.appendFileSync(loaderFile, '\n// LOADER_UPGRADE_TEST_MARKER\n', 'utf8');
    const upgraded = patchAntigravity({ installDir: upgInstall, dataDir: upgData, projectDir: upgProj, skipProcessCheck: true });
    assert.equal(upgraded.action, 'upgraded-loader');
    assert.ok(readAsarFile(upgAsar, 'dist/zh_loader.cjs').toString('utf8').includes('LOADER_UPGRADE_TEST_MARKER'));

    // 再次执行应幂等返回 already-patched
    const again = patchAntigravity({ installDir: upgInstall, dataDir: upgData, projectDir: upgProj, skipProcessCheck: true });
    assert.equal(again.action, 'already-patched');

    // 升级后的补丁包仍可逐字节无损还原为原版
    const restored = restoreAntigravity({ installDir: upgInstall, dataDir: upgData, projectDir: upgProj, skipProcessCheck: true });
    assert.equal(restored.action, 'restored');
    assert.equal(sha256File(upgAsar), origSha);

    // 验证 pruneOldBackups 保护当前在用原版且清理多余历史备份
    const pruneData = path.join(tmpRoot, 'prune-data');
    const pruneBakDir = path.join(pruneData, 'backups');
    fs.mkdirSync(pruneBakDir, { recursive: true });
    const records = [];
    for (let i = 0; i < 6; i++) {
      const p = path.join(pruneBakDir, `app.asar.2.3${i}.0.hash000${i}.bak`);
      fs.writeFileSync(p, `bak-${i}`, 'utf8');
      records.push({
        version: `2.3${i}.0`,
        originalSha256: `sha-${i}`,
        backupPath: p,
        createdAt: new Date(Date.UTC(2026, 11, 1 + i)).toISOString(),
      });
    }
    fs.writeFileSync(
      path.join(pruneData, 'manifest.json'),
      JSON.stringify({ backups: records, lastPatched: { originalSha256: 'sha-0', patchedSha256: 'patched-0' } }, null, 2),
      'utf8'
    );
    const pruneRes = pruneOldBackups({ installDir: upgInstall, dataDir: pruneData, keep: 3 });
    assert.equal(pruneRes.kept, 3);
    assert.equal(pruneRes.removed, 3);
    const afterManifest = JSON.parse(fs.readFileSync(path.join(pruneData, 'manifest.json'), 'utf8'));
    const keptShas = afterManifest.backups.map((b) => b.originalSha256).sort();
    assert.deepEqual(keptShas, ['sha-0', 'sha-4', 'sha-5']);
    assert.equal(fs.existsSync(records[0].backupPath), true);
    assert.equal(fs.existsSync(records[1].backupPath), false);

    // CLI prune-backups --keep 0 必须报错退出
    const cliEnv = { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
    let badKeepCode = 0;
    try {
      execFileSync(process.execPath, [path.join(PROJECT_DIR, 'cli.mjs'), 'prune-backups', '--keep', '0'], {
        cwd: PROJECT_DIR,
        env: cliEnv,
        stdio: 'pipe',
      });
    } catch (err) {
      badKeepCode = err.status;
    }
    assert.equal(badKeepCode, 1);
  });

  runTest('官方目录解析、模板转换、缓存回退、加载优先级与漏译报告验证', () => {
    const msg = (message) => ({ message });
    const zip = (files) => {
      const locals = [];
      const central = [];
      let offset = 0;
      for (const [name, obj] of Object.entries(files)) {
        const nameBuf = Buffer.from(name);
        const data = zlib.deflateRawSync(Buffer.from(JSON.stringify(obj)));
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(8, 8);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt16LE(nameBuf.length, 26);
        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(8, 10);
        cd.writeUInt32LE(data.length, 20);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt32LE(offset, 42);
        locals.push(local, nameBuf, data);
        central.push(cd, nameBuf);
        offset += 30 + nameBuf.length + data.length;
      }
      const cdBuf = Buffer.concat(central);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(Object.keys(files).length, 10);
      eocd.writeUInt32LE(cdBuf.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...locals, cdBuf, eocd]);
    };

    // 选一个只存在于社区词库的词条，用来验证官方译文优先于社区词库
    const readDict = (name) => JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'dicts', name), 'utf8'));
    const curated = Object.assign({}, ...['common', 'settings', 'sidebar_chat', 'titlebar_menus'].map((n) => readDict(`${n}.json`)));
    const communityOnly = Object.keys(readDict('00_community_zh.json')).find((k) => /^[A-Z][a-z]+ [a-z]+$/.test(k) && !(k in curated));
    assert.ok(communityOnly);

    const pairs = [
      ['Zebra panel', '斑马面板'],
      [communityOnly, '官方译文优先'],
      ['Discard Changes', '官方放弃'],
      ['Zebras', '斑马'],
      ['Open', '打开'],
      ['Open', '已打开'],
      ['Loading zebra\u2026', '正在加载斑马…'],
      ['Price is $AMOUNT$ for $NAME$ today', '$NAME$ 今日价格为 $$$AMOUNT$'],
      ['Fix $NAME$', '修复 $NAME$'],
      ['Read $START_LINK$the zebra docs$END_LINK$ first', '请先阅读$START_LINK$文档$END_LINK$'],
      ['$COUNT$ zebras', '$COUNT$ 匹斑马'],
      ['{N, plural, =1 {# hidden zebra} other {# hidden zebras}}', '{N, plural, =1 {# 匹隐藏斑马} other {# 匹隐藏斑马}}'],
      ['{N, plural, other {In $START_MENU$# herds$END_MENU$}}', '{N, plural, other {在 $START_MENU$# 群$END_MENU$中}}'],
      ['Untranslated zebra', 'Untranslated zebra'],
      ['Downloads', '下载'],
    ];
    const catalog = (extra = []) => {
      const en = {};
      const zh = {};
      [...pairs, ...extra].forEach(([e, z], i) => {
        en[i] = msg(e);
        zh[i] = msg(z);
      });
      for (let i = 0; i < 600; i++) {
        en[`f${i}`] = msg(`Filler text ${i}`);
        zh[`f${i}`] = msg(`填充文本 ${i}`);
      }
      return { 'i18n/en.json': en, 'i18n/zh-CN.json': zh };
    };

    const base = catalog();
    const built = buildOfficialDict(base['i18n/en.json'], base['i18n/zh-CN.json']);
    assert.equal(built.exact['Zebra panel'], '斑马面板');
    assert.equal(built.exact['Loading zebra...'], '正在加载斑马…');
    assert.equal(built.exact['1 hidden zebra'], '1 匹隐藏斑马');
    for (const key of ['Open', 'Downloads', 'Untranslated zebra']) assert.equal(key in built.exact, false, key);
    assert.deepEqual(built.ambiguous, [{ source: 'Open', translations: ['打开', '已打开'] }]);
    assert.equal(built.stats.skipped.richText, 2);
    assert.equal(built.stats.skipped.tooBroad, 1);
    assert.equal(built.rules.length, 3);

    const sandbox = { module: { exports: {} }, Set, Map, WeakMap, RegExp };
    vm.runInNewContext(fs.readFileSync(path.join(PROJECT_DIR, 'runtime', 'dom_translator.js'), 'utf8'), sandbox);
    const tr = sandbox.module.exports;
    const maps = tr.buildExactMaps(built.exact);
    const templates = tr.buildTemplateIndex(built.rules);
    const translate = (text, extra) => tr.translateText(text, maps.exactMap, [], maps.lowerExactMap, { templates, ...extra });
    assert.equal(translate(' Price is 5 for Tom today '), ' Tom 今日价格为 $5 ');
    assert.equal(translate('1,234 zebras'), '1,234 匹斑马');
    assert.equal(translate('12 hidden zebras'), '12 匹隐藏斑马');
    assert.equal(translate('many zebras'), null);
    assert.equal(translate('Fix login'), null);
    // 变量中含中文：骨架完整时翻译，固定词不足、中文落在变量之外或多行文本保持原文
    assert.equal(translate(' Price is 5 for 我的项目 today '), ' 我的项目 今日价格为 $5 ');
    assert.equal(translate('Price is 5 for 项目 A today'), '项目 A 今日价格为 $5');
    for (const text of ['Fix 登录问题', '价格 Price is 5 for Tom today', 'Price is 5 for 甲\n乙 today', '请看 Zebra panel 的说明', '项目 A 今日价格为 $5']) {
      assert.equal(translate(text), null, text);
    }
    // 多条规则同时命中时采用固定文字最多的一条；同样具体时沿用动态规则
    const overlap = tr.buildTemplateIndex([
      { key: 'h:Delete', pattern: '^Delete (.+?)\\?$', replace: '删除“$1”？' },
      { key: 'h:Delete', pattern: '^Delete the workspace (.+?)\\?$', replace: '删除工作区 $1？' },
    ]);
    const pick = (text, rules) => tr.translateText(text, maps.exactMap, tr.compileRegexRules(rules), maps.lowerExactMap, { templates: overlap });
    assert.equal(pick('Delete the workspace Tom?', []), '删除工作区 Tom？');
    assert.equal(pick('Delete Tom?', []), '删除“Tom”？');
    assert.equal(pick('Delete the workspace Tom?', [{ pattern: '^Delete (.+)$', replace: '移除 $1' }]), '删除工作区 Tom？');
    assert.equal(pick('Delete Tom?', [{ pattern: '^Delete (.+)\\?$', replace: '移除 $1？' }]), '移除 Tom？');
    const mixedRules = tr.compileRegexRules([
      { pattern: '^Failed to open (.+)$', replace: '无法打开 $1' },
      { pattern: '^Open (.+)$', replace: '打开 $1' },
    ]);
    assert.equal(tr.translateText('Failed to open 报告.md', maps.exactMap, mixedRules, maps.lowerExactMap), '无法打开 报告.md');
    assert.equal(tr.translateText('Open the big 报告', maps.exactMap, mixedRules, maps.lowerExactMap), null);
    const controlOnly = new Set(['Zebras']);
    assert.equal(translate('Zebras', { controlOnly, inControl: false, allowShortWord: true }), null);
    assert.equal(translate('Zebras', { controlOnly, inControl: true }), '斑马');

    // 内嵌 ZIP 前后有其他数据和无关 ZIP 时仍能定位
    const wrap = (files) => Buffer.concat([Buffer.from('MZ-head'), zip({ 'other.json': {} }), Buffer.from('gap'), zip(files), Buffer.from('tail')]);
    assert.equal(readEmbeddedCatalogs(wrap({ 'i18n/en.json': {} })), null);
    assert.equal(readEmbeddedCatalogs(wrap(base)).zh[0].message, '斑马面板');

    const install = path.join(tmpRoot, 'official-install');
    const data = path.join(tmpRoot, 'official-data');
    const server = path.join(install, 'resources', 'bin', 'language_server.exe');
    const opts = { installDir: install, dataDir: data, projectDir: PROJECT_DIR };
    createSyntheticAsar(path.join(install, 'resources', 'app.asar'), '2.43.0');
    assert.equal(syncRuntimeAndDicts(opts).official.action, 'unavailable');
    fs.mkdirSync(path.dirname(server), { recursive: true });
    fs.writeFileSync(server, wrap(base));
    const serverSha = sha256File(server);
    const first = syncRuntimeAndDicts(opts).official;
    assert.equal(first.action, 'updated');
    assert.equal(first.version, '2.43.0');
    assert.equal(syncRuntimeAndDicts(opts).official.action, 'cached');
    assert.equal(sha256File(server), serverSha, '不得修改 language_server.exe');

    // 真实加载器合并结果：项目词典 > 官方译文 > 社区词库，个人词典最高
    const loadPayload = () => {
      const handlers = {};
      let script = '';
      const contents = {
        getType: () => 'window',
        getURL: () => 'http://127.0.0.1:1234/',
        on: (name, fn) => (handlers[name] = fn),
        executeJavaScript: (code) => {
          script = code;
          return Promise.resolve();
        },
      };
      const electron = { app: { on: (_name, fn) => fn({}, contents) } };
      const mods = { fs, os, path, electron };
      vm.runInNewContext(fs.readFileSync(path.join(PROJECT_DIR, 'lib', 'zh_loader.cjs'), 'utf8'), {
        require: (name) => mods[name],
        process: { env: { ANTIGRAVITY_ZH_HOME: data } },
      });
      handlers['dom-ready']();
      const marker = 'api.installDomTranslator(';
      const start = script.lastIndexOf(marker) + marker.length;
      return JSON.parse(script.slice(start, script.indexOf(');\n  }', start)));
    };
    const customPath = path.join(data, 'dicts', 'custom.json');
    let payload = loadPayload();
    assert.equal(payload.exact[communityOnly], '官方译文优先');
    assert.equal(payload.exact['Discard Changes'], '放弃更改');
    assert.deepEqual(payload.controlOnly, ['Zebras']);
    assert.equal(payload.templates.length, 3);
    fs.writeFileSync(customPath, JSON.stringify({ Zebras: '自定斑马' }), 'utf8');
    payload = loadPayload();
    assert.equal(payload.exact.Zebras, '自定斑马');
    assert.deepEqual(payload.controlOnly, []);

    // 新版客户端：轮换英文清单，并在报告中列出新增漏译
    fs.writeFileSync(server, wrap(catalog([['Brand new giraffe', 'Brand new giraffe']])));
    assert.equal(refreshOfficialCatalog({ ...opts, version: '2.44.0' }).action, 'updated');
    const report = analyzeCoverage(data);
    assert.equal(report.previousVersion, '2.43.0');
    assert.equal(report.addedCount, 1);
    assert.deepEqual(report.added, [{ source: 'Brand new giraffe' }]);
    assert.ok(report.missing.some((item) => item.source === 'Untranslated zebra'));
    assert.ok(report.covered > report.coveredWithoutOfficial);
    assert.ok(formatReport(report).includes('Brand new giraffe'));

    // 解析失败保留上一次结果；关闭选项后加载器忽略官方译文
    const exactPath = path.join(data, 'official', 'exact.json');
    const before = sha256File(exactPath);
    fs.writeFileSync(server, wrap({ 'i18n/en.json': { a: msg('A') }, 'i18n/zh-CN.json': { a: msg('甲') } }));
    assert.equal(refreshOfficialCatalog(opts).action, 'failed');
    assert.equal(sha256File(exactPath), before);
    fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ useOfficialCatalog: false }), 'utf8');
    assert.equal(refreshOfficialCatalog(opts).action, 'disabled');
    payload = loadPayload();
    assert.equal('Zebra panel' in payload.exact, false);
    assert.equal(payload.templates.length, 0);

    // 旧版加载器会读取 dicts/ 下所有 JSON，官方译文不得出现在那里
    const projectDicts = fs.readdirSync(path.join(PROJECT_DIR, 'dicts'));
    assert.deepEqual(fs.readdirSync(path.join(data, 'dicts')).sort(), [...projectDicts, 'custom.json'].sort());
  });

  runTest('补丁过期检测、防降级、版本记录、损坏记录保护与右键菜单翻译验证', () => {
    const install = path.join(tmpRoot, 'outdated-install');
    const data = path.join(tmpRoot, 'outdated-data');
    const proj = path.join(tmpRoot, 'outdated-proj');
    const manifestPath = path.join(data, 'manifest.json');
    const asar = path.join(install, 'resources', 'app.asar');
    createSyntheticAsar(asar, '2.43.0');
    fs.writeFileSync(path.join(install, 'Antigravity.exe'), SAFE_DUMMY_EXE);
    for (const dir of ['lib', 'runtime', 'dicts']) fs.cpSync(path.join(PROJECT_DIR, dir), path.join(proj, dir), { recursive: true });
    fs.copyFileSync(path.join(PROJECT_DIR, 'cli.mjs'), path.join(proj, 'cli.mjs'));
    const setVersion = (version) => fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ version, type: 'module' }));
    const opts = { installDir: install, dataDir: data, projectDir: proj, skipProcessCheck: true };
    const patchInfo = () => getStatus(opts).patch;
    const checkUpdate = () => {
      const env = { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
      try {
        execFileSync(process.execPath, [path.join(proj, 'cli.mjs'), 'check-update', '--or-unpatched', '--install-dir', install, '--data-dir', data], { env, stdio: 'pipe' });
        return 0;
      } catch (err) {
        return err.status;
      }
    };

    setVersion('1.2.0');
    assert.equal(getStatus(opts).patch, null);
    patchAntigravity(opts);
    assert.equal(patchInfo().installedToolVersion, '1.2.0');
    assert.equal(patchInfo().outdated, false);
    assert.equal(checkUpdate(), 0);

    // check-update 快速路径：已是最新时跳过 Fuse 与进程查询；未汉化/过期时仍执行 Fuse 校验
    const runCheckWithOut = () => {
      const env = { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
      return spawnSync(process.execPath, [path.join(proj, 'cli.mjs'), 'check-update', '--or-unpatched', '--install-dir', install, '--data-dir', data], {
        env,
        encoding: 'utf8',
      });
    };
    const fastRes = runCheckWithOut();
    assert.equal(fastRes.status, 0);
    assert.ok(fastRes.stdout.includes('ASAR 校验  : 已跳过（补丁已是最新）'), fastRes.stdout);
    assert.ok(fastRes.stdout.includes('进程状态   : 已跳过（补丁已是最新）'), fastRes.stdout);

    const exePath = path.join(install, 'Antigravity.exe');
    const savedExe = fs.readFileSync(exePath);
    try {
      const enabledFuse = Buffer.concat([Buffer.from('MZ'), OFFICIAL_FUSE_SENTINEL, Buffer.from([1, 9]), Buffer.from('101110011', 'ascii')]);
      fs.writeFileSync(exePath, enabledFuse);
      // 补丁过期时触发真实 Fuse 检查，必须返回 3（拒绝修改）
      setVersion('1.2.1');
      const blockedOutdated = runCheckWithOut();
      assert.equal(blockedOutdated.status, 3, blockedOutdated.stdout);
      assert.ok(blockedOutdated.stdout.includes('已开启 ASAR 完整性校验'), blockedOutdated.stdout);
      setVersion('1.2.0');
    } finally {
      fs.writeFileSync(exePath, savedExe);
    }

    // 过期时 status 明确写出尚未升级
    const statusText = (record) => {
      const saved = fs.readFileSync(manifestPath, 'utf8');
      const m = JSON.parse(saved);
      m.lastPatched.toolVersion = record;
      fs.writeFileSync(manifestPath, JSON.stringify(m));
      const env = { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
      const out = spawnSync(process.execPath, [path.join(proj, 'cli.mjs'), 'status', '--install-dir', install, '--data-dir', data], { env, encoding: 'utf8' }).stdout;
      fs.writeFileSync(manifestPath, saved);
      return /补丁版本\s*: (.+)/.exec(out)[1].trim();
    };
    assert.equal(statusText('1.1.1'), '未升级，当前 v1.1.1，新版 v1.2.0 尚未生效');
    assert.equal(statusText('1.2.0'), 'v1.2.0（已是当前文件夹的版本）');

    // 模拟 v1.1.0 及更早的记录：没有工具版本
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    delete manifest.lastPatched.toolVersion;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    assert.equal(patchInfo().outdated, true);
    assert.equal(checkUpdate(), 2);
    assert.equal(patchAntigravity(opts).action, 'already-patched');
    assert.equal(checkUpdate(), 0);

    // 翻译引擎或加载器变化都应触发升级，升级一次后不再重复
    fs.appendFileSync(path.join(proj, 'runtime', 'dom_translator.js'), '\n// new runtime\n');
    assert.equal(checkUpdate(), 2);
    patchAntigravity(opts);
    assert.equal(checkUpdate(), 0);
    fs.appendFileSync(path.join(proj, 'lib', 'zh_loader.cjs'), '\n// new loader\n');
    setVersion('1.10.0');
    assert.equal(checkUpdate(), 2);
    assert.equal(patchAntigravity(opts).action, 'upgraded-loader');
    assert.equal(patchInfo().installedToolVersion, '1.10.0');
    assert.equal(checkUpdate(), 0);

    // 客户端仍在运行时返回 4，由启动脚本弹窗提示，不尝试打补丁
    if (process.platform === 'win32') {
      const runInstall = fs.realpathSync.native(install);
      const exe = path.join(runInstall, 'Antigravity.exe');
      fs.writeFileSync(
        exe,
        Buffer.concat([
          fs.readFileSync(path.join(process.env.SystemRoot, 'System32', 'PING.EXE')),
          OFFICIAL_FUSE_SENTINEL,
          Buffer.from([1, 9]),
          Buffer.from('101100011', 'ascii'),
        ])
      );
      const client = spawn(exe, ['-n', '60', '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
      try {
        const runCheck = (dataDir) => {
          const env = { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
          return spawnSync(process.execPath, [path.join(proj, 'cli.mjs'), 'check-update', '--or-unpatched', '--install-dir', runInstall, '--data-dir', dataDir], { env }).status;
        };
        assert.equal(runCheck(data), 0, '补丁已是最新时不提示');
        setVersion('1.10.1');
        assert.equal(runCheck(data), 4);
        setVersion('1.10.0');
      } finally {
        client.kill();
      }
    }

    // 仅换行符不同不算过期
    for (const file of ['lib/zh_loader.cjs', 'runtime/dom_translator.js']) {
      const target = path.join(proj, file);
      const text = fs.readFileSync(target, 'utf8').replace(/\r\n/g, '\n');
      fs.writeFileSync(target, text.replace(/\n/g, '\r\n'));
    }
    assert.equal(patchInfo().outdated, false);
    assert.equal(patchAntigravity(opts).action, 'already-patched');
    assert.equal(fs.readFileSync(path.join(data, 'runtime', 'dom_translator.js'), 'utf8').includes('\r'), false);

    // 旧文件夹的快捷方式不得把新补丁降级
    fs.appendFileSync(path.join(proj, 'lib', 'zh_loader.cjs'), '\n// older loader\n');
    setVersion('1.9.0');
    assert.equal(patchInfo().newerInstalled, true);
    assert.equal(checkUpdate(), 0);

    // 缺少原版备份时不反复尝试，只报告无法升级
    setVersion('1.11.0');
    const good = fs.readFileSync(manifestPath, 'utf8');
    fs.writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(good), backups: [] }));
    assert.equal(patchInfo().loaderUpgradeBlocked, true);
    assert.equal(checkUpdate(), 0);

    // 损坏的记录另存后再写入
    fs.writeFileSync(manifestPath, good);
    assert.equal(restoreAntigravity(opts).action, 'restored');
    fs.writeFileSync(manifestPath, '{"backups": [');
    assert.equal(patchAntigravity(opts).action, 'patched');
    const corrupt = fs.readdirSync(data).filter((f) => f.startsWith('manifest.json.corrupt-'));
    assert.equal(corrupt.length, 1);
    assert.equal(fs.readFileSync(path.join(data, corrupt[0]), 'utf8'), '{"backups": [');
    assert.equal(fs.readdirSync(data).some((f) => f.includes('.tmp-')), false);

    // 只写 role 的编辑菜单得到中文，role 保留；顶级菜单角色不受影响
    let built = null;
    const Menu = { buildFromTemplate: (template) => (built = template) };
    const mods = { fs, os, path, electron: { Menu, app: { on: () => {} } } };
    vm.runInNewContext(fs.readFileSync(path.join(PROJECT_DIR, 'lib', 'zh_loader.cjs'), 'utf8'), {
      require: (name) => mods[name],
      process: { env: { ANTIGRAVITY_ZH_HOME: data } },
    });
    Menu.buildFromTemplate([{ role: 'copy', enabled: true }, { role: 'selectAll' }, { role: 'editMenu' }, { type: 'separator' }]);
    assert.deepEqual(JSON.parse(JSON.stringify(built)), [
      { role: 'copy', enabled: true, label: '复制' },
      { role: 'selectAll', label: '全选' },
      { role: 'editMenu' },
      { type: 'separator' },
    ]);
  });

  console.log('\n全部自动化测试通过（沙盒内操作，未对真实安装目录做任何写入）。');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
