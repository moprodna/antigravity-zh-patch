import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function appendGithubOutputs(outputs) {
  const outFile = process.env.GITHUB_OUTPUT;
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${String(v).replace(/[\r\n]+/g, ' ')}`);
  if (outFile) {
    fs.appendFileSync(outFile, lines.join('\n') + '\n', 'utf8');
  }
  console.log('OUTPUTS:', JSON.stringify(outputs));
}

function safeGitShowJson(spec, fallback) {
  try {
    const raw = execFileSync('git', ['show', spec], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function readJsonFile(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function computeNextVersionTag(currentVersion) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(currentVersion || '1.0.0').trim());
  const major = match ? Number(match[1]) : 1;
  const minor = match ? Number(match[2]) : 0;
  let patch = match ? Number(match[3]) + 1 : 1;

  let tagsRaw = '';
  try {
    tagsRaw = execFileSync('git', ['tag', '-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    tagsRaw = '';
  }
  const existingTags = new Set(
    tagsRaw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
  );

  while (existingTags.has(`v${major}.${minor}.${patch}`)) {
    patch++;
  }
  const nextVersion = `${major}.${minor}.${patch}`;
  return { nextVersion, nextTag: `v${nextVersion}` };
}

function countDictStats(dictsDir) {
  const comm = readJsonFile(path.join(dictsDir, '00_community_zh.json'), {});
  const rx = readJsonFile(path.join(dictsDir, 'regex_rules.json'), []);
  let totalExact = 0;
  for (const name of fs.readdirSync(dictsDir)) {
    if (!name.endsWith('.json') || name === 'regex_rules.json' || name === 'menus_tray.json') continue;
    const obj = readJsonFile(path.join(dictsDir, name), {});
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      totalExact += Object.keys(obj).length;
    }
  }
  return {
    totalMitExact: Object.keys(comm).length,
    totalExact,
    totalRegex: Array.isArray(rx) ? rx.length : 0,
  };
}

function runPrepare() {
  const prevExact = safeGitShowJson('HEAD:dicts/00_community_zh.json', {});
  const curExact = readJsonFile('dicts/00_community_zh.json', {});
  const prevRegex = safeGitShowJson('HEAD:dicts/regex_rules.json', []);
  const curRegex = readJsonFile('dicts/regex_rules.json', []);

  let added = 0;
  let updated = 0;
  let removed = 0;
  for (const [k, v] of Object.entries(curExact)) {
    if (!Object.prototype.hasOwnProperty.call(prevExact, k)) {
      added++;
    } else if (prevExact[k] !== v) {
      updated++;
    }
  }
  for (const k of Object.keys(prevExact)) {
    if (!Object.prototype.hasOwnProperty.call(curExact, k)) {
      removed++;
    }
  }

  const regexChanged = JSON.stringify(prevRegex) !== JSON.stringify(curRegex);
  const hasChanges = added > 0 || updated > 0 || removed > 0 || regexChanged;

  if (!hasChanges) {
    appendGithubOutputs({
      has_changes: 'false',
      added: '0',
      updated: '0',
      removed: '0',
      regex_delta: '0',
    });
    return;
  }

  const pkg = readJsonFile('package.json', { name: 'antigravity-zh-patch', version: '1.0.2' });
  const { nextVersion, nextTag } = computeNextVersionTag(pkg.version);
  if (process.env.DRY_RUN !== 'true') {
    pkg.version = nextVersion;
    fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  }

  const stats = countDictStats('dicts');
  appendGithubOutputs({
    has_changes: 'true',
    next_version: nextVersion,
    next_tag: nextTag,
    added: String(added),
    updated: String(updated),
    removed: String(removed),
    regex_delta: String((Array.isArray(curRegex) ? curRegex.length : 0) - (Array.isArray(prevRegex) ? prevRegex.length : 0)),
    total_mit_exact: String(stats.totalMitExact),
    total_exact: String(stats.totalExact),
    total_regex: String(stats.totalRegex),
  });
}

async function fetchUpstreamCommitSummary() {
  try {
    const resp = await fetch('https://api.github.com/repos/yiheng8023/antigravity-chinese/commits?per_page=1', {
      headers: { 'User-Agent': 'antigravity-zh-patch-ci' },
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) return null;
    const arr = await resp.json();
    const top = Array.isArray(arr) ? arr[0] : null;
    if (!top || !top.sha) return null;
    const msg = String(top.commit && top.commit.message ? top.commit.message : '').split(/\r?\n/)[0].trim();
    const date = top.commit && top.commit.committer ? String(top.commit.committer.date || '') : '';
    return { sha: String(top.sha).slice(0, 7), msg, date };
  } catch {
    return null;
  }
}

async function runFinalizeZip(zipPath, extractedDir, notesOutPath) {
  if (!zipPath || !extractedDir || !notesOutPath) {
    throw new Error('用法: node sync_release_meta.mjs finalize-zip <zipPath> <extractedDir> <notesOutPath>');
  }

  for (const rel of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'create-shortcut.bat', 'launch-zh.bat', path.join('test', 'verify.mjs')]) {
    if (!fs.existsSync(path.join(extractedDir, rel))) {
      throw new Error(`压缩包缺少必需文件：${rel}`);
    }
  }

  const bats = fs.readdirSync(extractedDir).filter((f) => f.endsWith('.bat'));
  if (bats.length < 6) {
    throw new Error(`压缩包中 .bat 文件数量不足（预期 >= 6，实际 ${bats.length}）`);
  }
  for (const f of bats) {
    const buf = fs.readFileSync(path.join(extractedDir, f));
    const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    if (hasBom) {
      throw new Error(`压缩包内 ${f} 包含 UTF-8 BOM`);
    }
    const text = buf.toString('utf8');
    if (!text.includes('\r\n') || text.replace(/\r\n/g, '').includes('\n')) {
      throw new Error(`压缩包内 ${f} 未使用严格的 Windows CRLF 换行符`);
    }
  }

  const zipBuf = fs.readFileSync(zipPath);
  const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex').toLowerCase();
  const stats = countDictStats(path.join(extractedDir, 'dicts'));
  const upstream = await fetchUpstreamCommitSummary();

  const tag = process.env.NEXT_TAG || 'vNext';
  const added = process.env.DELTA_ADDED || '0';
  const updated = process.env.DELTA_UPDATED || '0';
  const removed = process.env.DELTA_REMOVED || '0';
  const regexDelta = Number(process.env.REGEX_DELTA || '0');
  const regexDeltaStr = regexDelta >= 0 ? `+${regexDelta}` : `${regexDelta}`;

  const lines = [
    `## Antigravity 2.0 Windows 轻量中文补丁 ${tag}`,
    '',
    '完整解压后双击 `create-shortcut.bat`，以后从桌面「Antigravity 中文版」启动即可。无需另装 Node.js。',
    '',
    '### 本次自动词库同步摘要',
    `- **静态 MIT 词条变化**：新增 **${added}** 条 / 更新 **${updated}** 条 / 移除 **${removed}** 条`,
    `- **严格 \`^...$\` 动态正则变化**：\`${regexDeltaStr}\`（当前共 **${stats.totalRegex}** 条）`,
    `- **随包词库规模**：MIT 社区静态词条 **${stats.totalMitExact}** 条，合计静态词条 **${stats.totalExact}** 条`,
  ];

  if (upstream) {
    lines.push(`- **上游参考提交**：\`yiheng8023/antigravity-chinese@${upstream.sha}\`（${upstream.date}）— ${upstream.msg}`);
  }

  lines.push(
    '',
    '### 质量与授权说明',
    '- 本次同步已由 GitHub Actions 自动完成 `npm test` 全量测试、压缩包二次解压验证与 `.bat` CRLF 换行校验。',
    '- 随包默认词典保持 **100% MIT 授权**（详见 `LICENSE` 与 `THIRD_PARTY_NOTICES.md`）。',
    '- 如需在本机个人环境中补充更多社区词条，可在应用补丁后执行 `node cli.mjs update-dicts --all-sources`（仅写入本机 `%USERPROFILE%\\.antigravity-zh\\dicts\\`）。',
    '',
    '### 校验信息',
    `- 附件：\`antigravity-zh-patch-win.zip\`（\`${zipBuf.length}\` 字节）`,
    `- \`SHA-256\`：\`${sha256}\``,
    ''
  );

  fs.mkdirSync(path.dirname(path.resolve(notesOutPath)), { recursive: true });
  fs.writeFileSync(notesOutPath, lines.join('\n'), 'utf8');
  // 客户端无法访问 GitHub API 时，用这份附件校验下载的压缩包
  fs.writeFileSync(path.join(path.dirname(zipPath), 'SHA256SUMS.txt'), `${sha256}  ${path.basename(zipPath)}\n`, 'utf8');

  appendGithubOutputs({
    zip_sha256: sha256,
    zip_size: String(zipBuf.length),
  });
}

const cmd = process.argv[2];
if (cmd === 'prepare') {
  runPrepare();
} else if (cmd === 'finalize-zip') {
  await runFinalizeZip(process.argv[3], process.argv[4], process.argv[5]);
} else {
  console.error(`未知子命令：${cmd || '(空)'}`);
  process.exit(1);
}
