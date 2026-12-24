import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readOfficialStatus, refreshOfficialCatalog } from './official_catalog.mjs';
import { isOlder, protectedDicts, readToolUpdate, writeAtomicUtf8 } from './release_dicts.mjs';
import { readAsarFile, readAsarHeader, rebuildAsarWithOverrides, verifyAsarArchive } from './asar.mjs';
import {
  checkElectronFuses,
  isAntigravityRunning,
  readInstalledVersion,
  resolveDataDir,
  resolveInstallDir,
  sanitizeVersionForFilename,
  sha256File,
} from './safety.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PATCH_MARKER = '/* __ANTIGRAVITY_ZH_PATCH_V1__ */';
export const DEFAULT_PROJECT_DIR = path.resolve(__dirname, '..');
export const DEFAULT_MAX_BACKUPS = 4;

function resolvePaths(opts = {}) {
  const projectDir = opts.projectDir ? path.resolve(opts.projectDir) : DEFAULT_PROJECT_DIR;
  const installDir = resolveInstallDir(opts.installDir);
  const dataDir = resolveDataDir(opts.dataDir);
  const resourcesDir = path.join(installDir, 'resources');
  return {
    projectDir,
    installDir,
    dataDir,
    exePath: path.join(installDir, 'Antigravity.exe'),
    asarPath: path.join(resourcesDir, 'app.asar'),
    backupsDir: path.join(dataDir, 'backups'),
    dictsDir: path.join(dataDir, 'dicts'),
    runtimeDir: path.join(dataDir, 'runtime'),
    configPath: path.join(dataDir, 'config.json'),
    manifestPath: path.join(dataDir, 'manifest.json'),
  };
}

function recordPatch(backup, hash) {
  if (!Array.isArray(backup.patchedSha256s)) backup.patchedSha256s = [];
  if (!backup.patchedSha256s.includes(hash)) backup.patchedSha256s.push(hash);
}

function readManifest(manifestPath) {
  if (!fs.existsSync(manifestPath)) {
    return { backups: [], lastPatched: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const backups = Array.isArray(parsed.backups) ? parsed.backups : [];
    const lastPatched = parsed.lastPatched || null;
    // 旧版只在 lastPatched 中保存对应关系，在下次写入前迁移。
    if (lastPatched?.patchedSha256) {
      const backup = backups.find((b) => b.originalSha256 === lastPatched.originalSha256);
      if (backup) recordPatch(backup, lastPatched.patchedSha256);
    }
    return { backups, lastPatched };
  } catch {
    return { backups: [], lastPatched: null };
  }
}

function writeManifest(manifestPath, manifest) {
  if (fs.existsSync(manifestPath)) {
    try {
      JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      // 记录已损坏：另存一份供排查，不直接覆盖
      fs.copyFileSync(manifestPath, `${manifestPath}.corrupt-${Date.now()}`);
    }
  }
  writeAtomicUtf8(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
}

function getMainEntryInfo(asarPath) {
  const pkgBuf = readAsarFile(asarPath, 'package.json');
  const pkg = JSON.parse(pkgBuf.toString('utf8'));
  const mainRel = String(pkg.main || 'dist/main.js').replace(/^\.\//, '').replace(/\\/g, '/');
  const mainDir = path.posix.dirname(mainRel);
  const loaderRel = mainDir === '.' ? 'zh_loader.cjs' : `${mainDir}/zh_loader.cjs`;
  const isEsm = !mainRel.endsWith('.cjs') && (pkg.type === 'module' || mainRel.endsWith('.mjs'));
  const mainCode = readAsarFile(asarPath, mainRel).toString('utf8');
  return { pkg, mainRel, loaderRel, isEsm, mainCode };
}

export function injectHookIntoMain(mainCode, isEsm) {
  if (mainCode.includes(PATCH_MARKER)) {
    return mainCode;
  }
  const hookLine = isEsm
    ? `${PATCH_MARKER} try { await import('./zh_loader.cjs'); } catch (_zhErr) {}`
    : `${PATCH_MARKER} try { require('./zh_loader.cjs'); } catch (_zhErr) {}`;

  let rest = mainCode;
  let prefix = '';

  if (rest.startsWith('\uFEFF')) {
    prefix += '\uFEFF';
    rest = rest.slice(1);
  }

  const shebangMatch = /^(#![^\r\n]*(?:\r?\n|$))/.exec(rest);
  if (shebangMatch) {
    prefix += shebangMatch[1];
    rest = rest.slice(shebangMatch[1].length);
  }

  const useStrictMatch = /^(\s*['"]use strict['"];?[ \t]*\r?\n?)/.exec(rest);
  if (useStrictMatch) {
    let directive = useStrictMatch[1];
    rest = rest.slice(directive.length);
    if (!directive.endsWith('\n') && !directive.endsWith('\r')) {
      directive += '\n';
    }
    return `${prefix}${directive}${hookLine}\n${rest}`;
  }

  return `${prefix}${hookLine}\n${rest}`;
}

/**
 * 同步运行时脚本与默认词典到用户目录，不覆盖用户自定义配置与 custom.json。
 */
export function syncRuntimeAndDicts(opts = {}) {
  const paths = resolvePaths(opts);
  fs.mkdirSync(paths.dictsDir, { recursive: true });
  fs.mkdirSync(paths.runtimeDir, { recursive: true });

  const srcRuntime = path.join(paths.projectDir, 'runtime', 'dom_translator.js');
  const dstRuntime = path.join(paths.runtimeDir, 'dom_translator.js');
  fs.writeFileSync(dstRuntime, readScript(srcRuntime), 'utf8');

  const srcDictsDir = path.join(paths.projectDir, 'dicts');
  const keep = protectedDicts(paths.dataDir);
  const copiedDicts = [];
  for (const name of fs.readdirSync(srcDictsDir)) {
    if (!name.endsWith('.json') || /^(custom|config)\.json$/i.test(name)) continue;
    const dest = path.join(paths.dictsDir, name);
    const explicitUpdate = opts.refreshCommunity && (name === '00_community_zh.json' || name === 'regex_rules.json');
    if (!explicitUpdate && keep.has(name) && fs.existsSync(dest)) continue;
    fs.copyFileSync(path.join(srcDictsDir, name), dest);
    copiedDicts.push(name);
  }

  const customDictPath = path.join(paths.dictsDir, 'custom.json');
  if (!fs.existsSync(customDictPath)) {
    fs.writeFileSync(
      customDictPath,
      JSON.stringify({ _comment: '在此添加你自己的英文->中文自定义词条（优先级最高，更新时自动保留）' }, null, 2) + '\n',
      'utf8'
    );
  }

  if (!fs.existsSync(paths.configPath)) {
    fs.writeFileSync(
      paths.configPath,
      JSON.stringify(
        {
          enabled: true,
          translateMenus: true,
          collectUntranslated: false,
          autoUpdateDicts: true,
          useOfficialCatalog: true,
        },
        null,
        2
      ) + '\n',
      'utf8'
    );
  }

  let version;
  try {
    version = readInstalledVersion(paths.installDir, getMainEntryInfo(paths.asarPath).pkg.version);
  } catch {}
  const official = refreshOfficialCatalog({
    installDir: paths.installDir,
    dataDir: paths.dataDir,
    version,
    force: Boolean(opts.forceOfficial),
  });

  return {
    official,
    dataDir: paths.dataDir,
    dictsDir: paths.dictsDir,
    runtimePath: dstRuntime,
    copiedDicts,
  };
}

// Git 检出与压缩包的换行符可能不同，统一后再写入和比较，避免相同版本被误判为过期
function normalizeEol(text) {
  return text.replace(/\r\n/g, '\n');
}

function readScript(filePath) {
  return normalizeEol(fs.readFileSync(filePath, 'utf8'));
}

function readInstalledLoaderSha(paths, mainInfo) {
  const source = readAsarFile(paths.asarPath, mainInfo.loaderRel).toString('utf8');
  return sha256Buffer(Buffer.from(normalizeEol(source), 'utf8'));
}

function readToolVersion(projectDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8')).version || null;
  } catch {
    return null;
  }
}

/** 查找与当前补丁哈希唯一对应且仍存在的原版备份记录。 */
function findUniqueBackup(manifest, patchedSha) {
  const matches = manifest.backups.filter((b) => Array.isArray(b.patchedSha256s) && b.patchedSha256s.includes(patchedSha));
  const candidate = matches.find((b) => fs.existsSync(b.backupPath));
  return candidate && matches.every((b) => b.originalSha256 === candidate.originalSha256) ? candidate : null;
}

/**
 * 比较客户端内已生效的补丁与当前工具目录。已安装版本更新时不视为过期，避免旧文件夹的快捷方式造成降级。
 */
function inspectPatch(paths, opts, mainInfo, manifest, asarSha256) {
  const toolVersion = readToolVersion(paths.projectDir);
  const record = manifest.lastPatched?.patchedSha256 === asarSha256 ? manifest.lastPatched : null;
  const installedToolVersion = record?.toolVersion || null;

  const installedRuntime = path.join(paths.runtimeDir, 'dom_translator.js');
  const runtimeOutdated =
    !fs.existsSync(installedRuntime) ||
    readScript(installedRuntime) !== readScript(path.join(paths.projectDir, 'runtime', 'dom_translator.js'));
  let loaderSha = '';
  try {
    loaderSha = readInstalledLoaderSha(paths, mainInfo);
  } catch {}
  const loaderOutdated = loaderSha !== sha256Buffer(buildLoaderBuffer(paths, opts));
  const canUpgradeLoader = findUniqueBackup(manifest, asarSha256) !== null;
  const newerInstalled = Boolean(installedToolVersion && toolVersion && isOlder(toolVersion, installedToolVersion));
  const versionOutdated = Boolean(toolVersion && (!installedToolVersion || isOlder(installedToolVersion, toolVersion)));

  return {
    toolVersion,
    installedToolVersion,
    newerInstalled,
    outdated: !newerInstalled && (runtimeOutdated || (canUpgradeLoader && (loaderOutdated || versionOutdated))),
    // 没有对应的原版备份，只能更新翻译引擎，无法自动升级加载器
    loaderUpgradeBlocked: !newerInstalled && loaderOutdated && !canUpgradeLoader,
  };
}

/**
 * 只读检查当前安装版本、补丁状态、Fuse 安全状态与运行进程状态。
 */
export function getStatus(opts = {}) {
  const paths = resolvePaths(opts);
  if (!fs.existsSync(paths.installDir) || !fs.existsSync(paths.asarPath)) {
    return {
      state: 'not-found',
      installDir: paths.installDir,
      dataDir: paths.dataDir,
      asarExists: false,
    };
  }

  const asarSha256 = sha256File(paths.asarPath);
  const fuse = opts.skipFuseCheck
    ? { found: false, asarIntegrityEnabled: false, safe: true, skipped: true, reason: 'skipped' }
    : checkElectronFuses(paths.exePath);
  const processInfo = opts.skipProcessCheck
    ? { running: false, pids: [], skipped: true }
    : isAntigravityRunning(paths.installDir);
  const mainInfo = getMainEntryInfo(paths.asarPath);
  const version = readInstalledVersion(paths.installDir, mainInfo.pkg && mainInfo.pkg.version);
  const hasMarker = mainInfo.mainCode.includes(PATCH_MARKER);
  const manifest = readManifest(paths.manifestPath);

  let state = 'unpatched';
  if (!fuse.safe) {
    state = 'fuse-blocked';
  } else if (hasMarker) {
    state = 'patched';
  } else if (manifest.lastPatched && manifest.lastPatched.patchedSha256 && manifest.lastPatched.patchedSha256 !== asarSha256) {
    state = 'needs-repatch';
  }

  return {
    state,
    asarExists: true,
    version,
    installDir: paths.installDir,
    exePath: paths.exePath,
    dataDir: paths.dataDir,
    asarPath: paths.asarPath,
    asarSha256,
    mainEntry: mainInfo.mainRel,
    hasMarker,
    fuse,
    running: processInfo,
    backupsCount: manifest.backups.length,
    patch: hasMarker ? inspectPatch(paths, opts, mainInfo, manifest, asarSha256) : null,
    toolVersion: readToolVersion(paths.projectDir),
    official: readOfficialStatus(paths.dataDir),
    toolUpdate: readToolUpdate(paths.dataDir, readToolVersion(paths.projectDir)),
    lastPatched: manifest.lastPatched,
  };
}

function formatFuseError(fuse) {
  switch (fuse && fuse.reason) {
    case 'exe-not-found':
      return '未找到 Antigravity.exe，无法校验运行环境与安全标志位，已安全中止补丁操作。';
    case 'no-fuse-wire':
      return '未在 Antigravity.exe 中检测到 Electron Fuse 标志位，无法确认 ASAR 完整性校验状态，出于安全考虑已中止补丁操作。';
    case 'fuse-header-invalid':
      return '检测到 Antigravity.exe 的 Electron Fuse 结构异常或截断，出于安全考虑已中止补丁操作。';
    case 'fuse-unknown-state':
      return '检测到 Antigravity.exe 中存在无法识别的 Electron ASAR 校验状态，出于安全考虑已中止补丁操作。';
    default:
      return '检测到新版 Antigravity.exe 已启用 Electron ASAR 完整性校验（EnableEmbeddedAsarIntegrityValidation）。为防止应用启动崩溃与合规风险，已自动中止补丁操作。';
  }
}

function buildLoaderBuffer(paths, opts = {}) {
  let loaderSource = readScript(path.join(paths.projectDir, 'lib', 'zh_loader.cjs'));
  if (opts.dataDir || paths.dataDir !== resolveDataDir()) {
    loaderSource = loaderSource.replace(/'__AGY_ZH_EMBEDDED_DATA_DIR__'/, () => JSON.stringify(paths.dataDir));
  }
  return Buffer.from(loaderSource, 'utf8');
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function getBackupTimestamp(record) {
  const parsed = record && typeof record.createdAt === 'string' ? Date.parse(record.createdAt) : NaN;
  if (Number.isFinite(parsed)) return parsed;
  try {
    if (record && record.backupPath && fs.existsSync(record.backupPath)) {
      return fs.statSync(record.backupPath).mtimeMs;
    }
  } catch {}
  return 0;
}

function isPathInsideDir(filePath, dirPath) {
  const resolvedFile = path.resolve(filePath);
  const resolvedDir = path.resolve(dirPath);
  const rel = path.relative(resolvedDir, resolvedFile);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 清理多余的历史原版备份文件，始终保护当前在用的原版备份。
 * @param {{ dataDir?: string, installDir?: string, keep?: number, protectedOriginalSha?: string }} [opts]
 */
export function pruneOldBackups(opts = {}) {
  const paths = resolvePaths(opts);
  const keep = opts.keep === undefined ? DEFAULT_MAX_BACKUPS : Number(opts.keep);
  if (!Number.isInteger(keep) || keep < 1) {
    throw new Error(`选项 --keep 必须为大于等于 1 的整数：${opts.keep}`);
  }

  const manifest = readManifest(paths.manifestPath);
  if (manifest.backups.length === 0) {
    return { kept: 0, removed: 0, removedFiles: [] };
  }

  const protectedShas = new Set();
  if (opts.protectedOriginalSha) {
    protectedShas.add(opts.protectedOriginalSha);
  }
  if (manifest.lastPatched && manifest.lastPatched.originalSha256) {
    protectedShas.add(manifest.lastPatched.originalSha256);
  }
  if (fs.existsSync(paths.asarPath)) {
    try {
      const curAsarSha = sha256File(paths.asarPath);
      for (const b of manifest.backups) {
        if (!b) continue;
        if (
          b.originalSha256 === curAsarSha ||
          (Array.isArray(b.patchedSha256s) && b.patchedSha256s.includes(curAsarSha))
        ) {
          protectedShas.add(b.originalSha256);
        }
      }
    } catch {}
  }

  const sorted = [...manifest.backups]
    .filter((b) => b && typeof b.backupPath === 'string' && typeof b.originalSha256 === 'string')
    .sort((a, b) => getBackupTimestamp(b) - getBackupTimestamp(a));

  const keptRecords = [];
  const keptSet = new Set();
  for (const b of sorted) {
    if (protectedShas.has(b.originalSha256)) {
      keptRecords.push(b);
      keptSet.add(b);
    }
  }
  for (const b of sorted) {
    if (keptRecords.length >= keep) break;
    if (keptSet.has(b)) continue;
    keptRecords.push(b);
    keptSet.add(b);
  }

  const removedRecords = sorted.filter((b) => !keptSet.has(b));
  const keptPaths = new Set(keptRecords.map((b) => path.resolve(b.backupPath).toLowerCase()));
  const removedFiles = [];

  for (const b of removedRecords) {
    const resolvedBak = path.resolve(b.backupPath);
    if (
      isPathInsideDir(resolvedBak, paths.backupsDir) &&
      resolvedBak.toLowerCase().endsWith('.bak') &&
      !keptPaths.has(resolvedBak.toLowerCase()) &&
      fs.existsSync(resolvedBak)
    ) {
      fs.unlinkSync(resolvedBak);
      removedFiles.push(path.basename(resolvedBak));
    }
  }

  if (removedRecords.length > 0) {
    manifest.backups = keptRecords.sort((a, b) => getBackupTimestamp(a) - getBackupTimestamp(b));
    writeManifest(paths.manifestPath, manifest);
  }

  return {
    kept: keptRecords.length,
    removed: removedRecords.length,
    removedFiles,
  };
}

/**
 * 对 Antigravity 2.0 桌面端应用界面与菜单汉化补丁（若已打补丁且检测到新版 loader，自动基于原版备份升级）。
 */
export function patchAntigravity(opts = {}) {
  const paths = resolvePaths(opts);
  if (!fs.existsSync(paths.asarPath)) {
    throw new Error(`未找到 app.asar：${paths.asarPath}`);
  }

  const fuse = checkElectronFuses(paths.exePath);
  if (!fuse.safe) {
    const err = new Error(formatFuseError(fuse));
    err.code = 'FUSE_BLOCKED';
    throw err;
  }

  const processInfo = opts.skipProcessCheck ? { running: false, pids: [] } : isAntigravityRunning(paths.installDir);
  if (processInfo.running) {
    const err = new Error(
      `检测到 Antigravity.exe 正在运行（PID: ${processInfo.pids.join(', ')}）。请先关闭所有 Antigravity 窗口；如果右下角托盘有图标，再右键退出，然后再执行补丁。`
    );
    err.code = 'APP_RUNNING';
    throw err;
  }

  const currentSha = sha256File(paths.asarPath);
  const mainInfo = getMainEntryInfo(paths.asarPath);
  const version = readInstalledVersion(paths.installDir, mainInfo.pkg && mainInfo.pkg.version);
  const loaderBuf = buildLoaderBuffer(paths, opts);
  const expectedLoaderSha = sha256Buffer(loaderBuf);
  const toolVersion = readToolVersion(paths.projectDir);

  let isLoaderUpgrade = false;
  let manifest = readManifest(paths.manifestPath);
  let backupRecord = null;
  let sourceAsarPath = paths.asarPath;
  let targetMainInfo = mainInfo;
  let originalSha = currentSha;

  if (mainInfo.mainCode.includes(PATCH_MARKER)) {
    let currentLoaderSha = '';
    try {
      currentLoaderSha = readInstalledLoaderSha(paths, mainInfo);
    } catch {}

    if (currentLoaderSha === expectedLoaderSha) {
      const syncRes = syncRuntimeAndDicts(opts);
      if (manifest.lastPatched?.patchedSha256 === currentSha && manifest.lastPatched.toolVersion !== toolVersion) {
        manifest.lastPatched.toolVersion = toolVersion;
        writeManifest(paths.manifestPath, manifest);
      }
      return {
        action: 'already-patched',
        version,
        asarSha256: currentSha,
        mainEntry: mainInfo.mainRel,
        syncRes,
      };
    }

    const candidate = findUniqueBackup(manifest, currentSha);
    if (!candidate || sha256File(candidate.backupPath) !== candidate.originalSha256) {
      const syncRes = syncRuntimeAndDicts(opts);
      return {
        action: 'already-patched',
        loaderUpgradeSkipped: true,
        version,
        asarSha256: currentSha,
        mainEntry: mainInfo.mainRel,
        syncRes,
      };
    }

    isLoaderUpgrade = true;
    backupRecord = candidate;
    sourceAsarPath = candidate.backupPath;
    originalSha = candidate.originalSha256;
    targetMainInfo = getMainEntryInfo(sourceAsarPath);
  } else {
    // 1. 先确保原版 app.asar 被完整无损备份，并立即持久化备份索引到 manifest.json
    fs.mkdirSync(paths.backupsDir, { recursive: true });
    backupRecord = manifest.backups.find((b) => b.originalSha256 === currentSha && fs.existsSync(b.backupPath));
    if (backupRecord && sha256File(backupRecord.backupPath) !== currentSha) {
      throw new Error('原版备份文件校验失败，已中止补丁操作。请检查备份目录。');
    }
    if (!backupRecord) {
      const backupName = `app.asar.${sanitizeVersionForFilename(version)}.${currentSha.slice(0, 8)}.bak`;
      const backupPath = path.join(paths.backupsDir, backupName);
      fs.copyFileSync(paths.asarPath, backupPath);
      const verifyBakSha = sha256File(backupPath);
      if (verifyBakSha !== currentSha) {
        throw new Error('备份文件校验失败，已中止补丁操作');
      }
      backupRecord = {
        version,
        originalSha256: currentSha,
        backupPath,
        createdAt: new Date().toISOString(),
      };
      manifest.backups.push(backupRecord);
      writeManifest(paths.manifestPath, manifest);
    }
  }

  const syncRes = syncRuntimeAndDicts(opts);
  const hookedMain = injectHookIntoMain(targetMainInfo.mainCode, targetMainInfo.isEsm);
  const overrides = new Map([
    [targetMainInfo.mainRel, Buffer.from(hookedMain, 'utf8')],
    [targetMainInfo.loaderRel, loaderBuf],
  ]);

  // 2. 先在暂存文件构建并完成全量 SHA-256 校验，校验通过后再原子替换正式 app.asar
  const stagedPath = `${paths.asarPath}.staged-${process.pid}-${Date.now()}`;
  let verifyRes;
  try {
    rebuildAsarWithOverrides(sourceAsarPath, stagedPath, overrides);
    verifyRes = verifyAsarArchive(stagedPath, { strictHashes: true });
    // 先持久化补丁与原版的对应关系，避免替换后意外退出导致无法还原。
    recordPatch(backupRecord, sha256File(stagedPath));
    writeManifest(paths.manifestPath, manifest);
  } catch (err) {
    try {
      if (fs.existsSync(stagedPath)) fs.unlinkSync(stagedPath);
    } catch {}
    throw err;
  }

  try {
    fs.renameSync(stagedPath, paths.asarPath);
  } catch (err) {
    try {
      if (fs.existsSync(stagedPath)) fs.unlinkSync(stagedPath);
    } catch {}
    if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) {
      const lockErr = new Error(
        `无法替换 ${paths.asarPath}，文件当前正被进程占用（${err.code}）。请确认 Antigravity 桌面端已完全退出后再试。`
      );
      lockErr.code = 'FILE_LOCKED';
      throw lockErr;
    }
    throw err;
  }

  let patchedSha;
  try {
    readAsarHeader(paths.asarPath);
    patchedSha = sha256File(paths.asarPath);
  } catch (postErr) {
    // 若替换后极小概率读取异常，尝试立即从备份自动回滚
    try {
      const rollbackTmp = `${paths.asarPath}.rollback-${process.pid}`;
      fs.copyFileSync(backupRecord.backupPath, rollbackTmp);
      fs.renameSync(rollbackTmp, paths.asarPath);
    } catch {}
    throw postErr;
  }

  manifest.lastPatched = {
    version,
    toolVersion,
    originalSha256: originalSha,
    patchedSha256: patchedSha,
    mainEntry: targetMainInfo.mainRel,
    loaderEntry: targetMainInfo.loaderRel,
    patchedAt: new Date().toISOString(),
  };
  writeManifest(paths.manifestPath, manifest);

  let pruneRes = null;
  if (opts.maxBackups !== 0) {
    try {
      pruneRes = pruneOldBackups({
        ...opts,
        protectedOriginalSha: backupRecord.originalSha256,
        keep: opts.maxBackups ?? DEFAULT_MAX_BACKUPS,
      });
    } catch {}
  }

  return {
    action: isLoaderUpgrade ? 'upgraded-loader' : 'patched',
    version,
    originalSha256: originalSha,
    patchedSha256: patchedSha,
    backupPath: backupRecord.backupPath,
    mainEntry: targetMainInfo.mainRel,
    loaderEntry: targetMainInfo.loaderRel,
    verifyRes,
    syncRes,
    pruneRes,
  };
}

/**
 * 从备份无损还原官方原版 app.asar。
 */
export function restoreAntigravity(opts = {}) {
  const paths = resolvePaths(opts);
  if (!fs.existsSync(paths.asarPath)) {
    throw new Error(`未找到 app.asar：${paths.asarPath}`);
  }

  const processInfo = opts.skipProcessCheck ? { running: false, pids: [] } : isAntigravityRunning(paths.installDir);
  if (processInfo.running) {
    const err = new Error(
      `检测到 Antigravity.exe 正在运行（PID: ${processInfo.pids.join(', ')}）。请先关闭所有 Antigravity 窗口；如果右下角托盘有图标，再右键退出，然后再还原。`
    );
    err.code = 'APP_RUNNING';
    throw err;
  }

  const status = getStatus({ ...opts, skipProcessCheck: true });
  if (!status.hasMarker) {
    return {
      action: 'already-original',
      version: status.version,
      asarSha256: status.asarSha256,
    };
  }

  const manifest = readManifest(paths.manifestPath);
  const matches = manifest.backups.filter((b) =>
    Array.isArray(b.patchedSha256s) && b.patchedSha256s.includes(status.asarSha256)
  );
  const backup = matches.find((b) => fs.existsSync(b.backupPath));
  if (!backup || matches.some((b) => b.originalSha256 !== backup.originalSha256)) {
    throw new Error('当前 app.asar 的 SHA-256 无法唯一匹配原版备份，无法安全还原。');
  }

  const bakSha = sha256File(backup.backupPath);
  if (bakSha !== backup.originalSha256) {
    throw new Error(`备份文件校验失败（期望 ${backup.originalSha256}，实际 ${bakSha}），拒绝还原。`);
  }

  const tmpRestore = `${paths.asarPath}.restore-${process.pid}-${Date.now()}.tmp`;
  fs.copyFileSync(backup.backupPath, tmpRestore);
  try {
    const tmpSha = sha256File(tmpRestore);
    if (tmpSha !== backup.originalSha256) {
      throw new Error('还原暂存文件 SHA-256 校验失败，已中止覆盖原文件。');
    }
    readAsarHeader(tmpRestore);
    fs.renameSync(tmpRestore, paths.asarPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpRestore)) fs.unlinkSync(tmpRestore);
    } catch {}
    if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) {
      const lockErr = new Error(
        `无法还原 ${paths.asarPath}，文件当前正被进程占用（${err.code}）。请确认 Antigravity 桌面端已完全退出后再试。`
      );
      lockErr.code = 'FILE_LOCKED';
      throw lockErr;
    }
    throw err;
  }

  const restoredSha = sha256File(paths.asarPath);
  if (restoredSha !== backup.originalSha256) {
    throw new Error('还原后 SHA-256 与原版不一致，请检查磁盘状态。');
  }

  if (manifest.lastPatched?.patchedSha256 === status.asarSha256) manifest.lastPatched = null;
  writeManifest(paths.manifestPath, manifest);

  return {
    action: 'restored',
    version: status.version,
    restoredSha256: restoredSha,
    backupPath: backup.backupPath,
  };
}
