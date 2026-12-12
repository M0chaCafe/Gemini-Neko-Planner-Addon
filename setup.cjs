#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, spawn } = require('node:child_process');
const { readAsarLayout, patchAsarArchive, validateAsarCandidate } = require('./src/asar_patcher');

const REPO_ROOT = __dirname;
const ADDON_ID = 'neko-planner-addon';
const BASE_PLUGIN_ID = 'gemini-neko-cockpit';

const GEMINI_CONFIG_DIR = process.env.ANTIGRAVITY_CONFIG_DIR
  ? path.resolve(process.env.ANTIGRAVITY_CONFIG_DIR)
  : path.join(os.homedir(), '.gemini', 'config');

const ADDON_DEST_DIR = path.join(GEMINI_CONFIG_DIR, 'plugins', ADDON_ID);
const SKILL_DEST_DIR = path.join(ADDON_DEST_DIR, 'skills', ADDON_ID);
const SCRIPTS_DEST_DIR = path.join(ADDON_DEST_DIR, 'scripts');
const HOOKS_DEST_DIR = path.join(ADDON_DEST_DIR, 'hooks');
const OVERLAY_DEST_DIR = path.join(ADDON_DEST_DIR, 'overlay');

const ADDON_BEGIN = '// ===== NEKO_PLANNER_ADDON_BEGIN =====';
const ADDON_END = '// ===== NEKO_PLANNER_ADDON_END =====';
const BASE_HUD_BEGIN = '// ===== GEMINI_NEKO_HUD_BEGIN =====';
const STAGED_SUFFIX = '.neko-planner-staged';

function resolveAntigravityResourcesDir(explicitDir) {
  if (explicitDir && fs.existsSync(path.join(explicitDir, 'app.asar'))) return explicitDir;
  const candidates = [];
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(localApp, 'Programs', 'antigravity', 'resources'),
      path.join(localApp, 'Programs', 'Antigravity', 'resources')
    );
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Antigravity.app/Contents/Resources');
  } else {
    candidates.push(
      '/opt/Antigravity/resources',
      '/usr/share/antigravity/resources',
      path.join(os.homedir(), '.local', 'share', 'antigravity', 'resources')
    );
  }
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'app.asar'))) return dir;
  }
  return '';
}

function isAntigravityRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', "(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue).Count"],
      { encoding: 'utf8', timeout: 4000 }
    ).trim();
    return parseInt(out, 10) > 0;
  } catch {
    return false;
  }
}

function killAntigravityWindows() {
  if (process.platform !== 'win32') return;
  try {
    execFileSync('taskkill.exe', ['/f', '/im', 'Antigravity.exe', '/t'], { stdio: 'ignore', timeout: 6000 });
  } catch {}
}

function relaunchAntigravityWindows(resourcesDir) {
  if (process.platform !== 'win32' || !resourcesDir) return;
  const exe = path.join(path.dirname(resourcesDir), 'Antigravity.exe');
  if (!fs.existsSync(exe)) return;
  try {
    const child = spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
  } catch {}
}

function stripAddonMarkers(text) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\n?${esc(ADDON_BEGIN)}[\\s\\S]*?${esc(ADDON_END)}\\n?`, 'g');
  return String(text || '').replace(re, '').trimEnd();
}

function installAddonFiles() {
  fs.mkdirSync(SKILL_DEST_DIR, { recursive: true });
  fs.mkdirSync(SCRIPTS_DEST_DIR, { recursive: true });
  fs.mkdirSync(HOOKS_DEST_DIR, { recursive: true });
  fs.mkdirSync(OVERLAY_DEST_DIR, { recursive: true });

  fs.copyFileSync(path.join(REPO_ROOT, 'plugin.json'), path.join(ADDON_DEST_DIR, 'plugin.json'));
  if (fs.existsSync(path.join(REPO_ROOT, 'README.md'))) {
    fs.copyFileSync(path.join(REPO_ROOT, 'README.md'), path.join(ADDON_DEST_DIR, 'README.md'));
  }
  if (fs.existsSync(path.join(REPO_ROOT, 'hooks.json'))) {
    fs.copyFileSync(path.join(REPO_ROOT, 'hooks.json'), path.join(ADDON_DEST_DIR, 'hooks.json'));
  }
  fs.copyFileSync(
    path.join(REPO_ROOT, 'skills', ADDON_ID, 'SKILL.md'),
    path.join(SKILL_DEST_DIR, 'SKILL.md')
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, 'scripts', 'import_plan.cjs'),
    path.join(SCRIPTS_DEST_DIR, 'import_plan.cjs')
  );
  for (const hf of ['pre_invocation.cjs', 'post_stop_sync.cjs']) {
    const src = path.join(REPO_ROOT, 'hooks', hf);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(HOOKS_DEST_DIR, hf));
    }
  }
  for (const ofile of ['pet.html', 'pet.js', 'panel.html']) {
    const src = path.join(REPO_ROOT, 'overlay', ofile);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(OVERLAY_DEST_DIR, ofile));
    }
  }
  fs.copyFileSync(
    path.join(REPO_ROOT, 'addon', 'preload_planner.js'),
    path.join(OVERLAY_DEST_DIR, 'preload_planner.js')
  );
}

function removeAddonFiles(keepUserData = true) {
  if (!fs.existsSync(ADDON_DEST_DIR)) return;
  if (!keepUserData) {
    fs.rmSync(ADDON_DEST_DIR, { recursive: true, force: true });
    return;
  }
  const removeList = [
    path.join(ADDON_DEST_DIR, 'plugin.json'),
    path.join(ADDON_DEST_DIR, 'README.md'),
    path.join(ADDON_DEST_DIR, 'hooks.json'),
    path.join(ADDON_DEST_DIR, 'hooks'),
    path.join(ADDON_DEST_DIR, 'overlay'),
    path.join(ADDON_DEST_DIR, 'skills'),
    path.join(ADDON_DEST_DIR, 'scripts')
  ];
  for (const p of removeList) {
    try {
      if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
    } catch {}
  }
}

function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {}
}

function replaceFileWithRetry(srcPath, dstPath, retries = 8) {
  let lastErr = null;
  for (let i = 0; i < retries; i++) {
    try {
      fs.copyFileSync(srcPath, dstPath);
      try { fs.unlinkSync(srcPath); } catch {}
      return { ok: true };
    } catch (err) {
      lastErr = err;
      sleepSync(350);
    }
  }
  return { ok: false, error: lastErr };
}

function inspectStatus(resourcesDir) {
  const asarPath = resourcesDir ? path.join(resourcesDir, 'app.asar') : '';
  const stagedPath = asarPath ? `${asarPath}${STAGED_SUFFIX}` : '';
  const basePluginInstalled = fs.existsSync(path.join(GEMINI_CONFIG_DIR, 'plugins', BASE_PLUGIN_ID, 'plugin.json'));
  const result = {
    addonId: ADDON_ID,
    addonDir: ADDON_DEST_DIR,
    addonSkillInstalled: fs.existsSync(path.join(SKILL_DEST_DIR, 'SKILL.md')),
    addonCliInstalled: fs.existsSync(path.join(SCRIPTS_DEST_DIR, 'import_plan.cjs')),
    addonHookInstalled: fs.existsSync(path.join(ADDON_DEST_DIR, 'hooks.json')),
    addonOverlayInstalled: fs.existsSync(path.join(OVERLAY_DEST_DIR, 'pet.html')) && fs.existsSync(path.join(OVERLAY_DEST_DIR, 'panel.html')),
    userDataExists: fs.existsSync(path.join(ADDON_DEST_DIR, 'planner_data.json')),
    basePluginInstalled,
    resourcesDir: resourcesDir || null,
    asarFound: Boolean(asarPath && fs.existsSync(asarPath)),
    stagedPending: Boolean(stagedPath && fs.existsSync(stagedPath)),
    baseHudMainPatched: false,
    baseHudPreloadPatched: false,
    addonMainPatched: false,
    addonPreloadPatched: false,
    zhLocalizationIntact: false
  };

  if (result.asarFound) {
    const layout = readAsarLayout(asarPath);
    const mainEntry = layout.files.get('dist/main.js');
    const preloadEntry = layout.files.get('dist/preload.js');
    const mainTxt = mainEntry && mainEntry.body ? mainEntry.body.toString('utf8') : '';
    const preloadTxt = preloadEntry && preloadEntry.body ? preloadEntry.body.toString('utf8') : '';
    result.baseHudMainPatched = mainTxt.includes(BASE_HUD_BEGIN);
    result.baseHudPreloadPatched = preloadTxt.includes(BASE_HUD_BEGIN);
    result.addonMainPatched = mainTxt.includes(ADDON_BEGIN) && mainTxt.includes(ADDON_END);
    result.addonPreloadPatched = preloadTxt.includes(ADDON_BEGIN) && preloadTxt.includes(ADDON_END);
    result.zhLocalizationIntact = mainTxt.includes('AG_ZH') || preloadTxt.includes('AG_ZH');
  }
  return result;
}

function buildPatchedAsar(resourcesDir, mode) {
  const asarPath = path.join(resourcesDir, 'app.asar');
  const backupPath = path.join(resourcesDir, 'app.asar.neko-planner.bak');
  const stagedPath = `${asarPath}${STAGED_SUFFIX}`;
  const mainSnippet = fs.readFileSync(path.join(REPO_ROOT, 'addon', 'main_planner.js'), 'utf8').trim();
  const preloadSnippet = fs.readFileSync(path.join(REPO_ROOT, 'addon', 'preload_planner.js'), 'utf8').trim();

  if (!fs.existsSync(backupPath)) {
    fs.copyFileSync(asarPath, backupPath);
  }

  const modifiers = {
    'dist/main.js': (orig) => {
      const cleaned = stripAddonMarkers(orig);
      if (mode === 'uninstall') return `${cleaned}\n`;
      return `${cleaned}\n\n${mainSnippet}\n`;
    },
    'dist/preload.js': (orig) => {
      const cleaned = stripAddonMarkers(orig);
      if (mode === 'uninstall') return `${cleaned}\n`;
      return `${cleaned}\n\n${preloadSnippet}\n`;
    }
  };

  patchAsarArchive(asarPath, stagedPath, modifiers);
  validateAsarCandidate(asarPath, stagedPath, ['dist/main.js', 'dist/preload.js']);
  return { asarPath, stagedPath };
}

function parseCli(argv) {
  const opts = {
    installDir: '',
    check: false,
    uninstall: false,
    purgeData: false,
    kill: false,
    relaunch: false,
    applyStaged: false,
    skillOnly: false,
    force: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--install-dir') opts.installDir = argv[++i] || '';
    else if (a === '--check') opts.check = true;
    else if (a === '--uninstall') opts.uninstall = true;
    else if (a === '--purge-data') opts.purgeData = true;
    else if (a === '--kill') opts.kill = true;
    else if (a === '--relaunch') opts.relaunch = true;
    else if (a === '--apply-staged') opts.applyStaged = true;
    else if (a === '--skill-only') opts.skillOnly = true;
    else if (a === '--force') opts.force = true;
  }
  return opts;
}

function main() {
  const opts = parseCli(process.argv.slice(2));
  const resourcesDir = resolveAntigravityResourcesDir(opts.installDir);

  if (opts.check) {
    const st = inspectStatus(resourcesDir);
    console.log(JSON.stringify(st, null, 2));
    return;
  }

  if (opts.applyStaged) {
    if (!resourcesDir) {
      console.error('[ERROR] 未找到 Antigravity resources 目录，请使用 --install-dir 指定路径。');
      process.exit(1);
    }
    const asarPath = path.join(resourcesDir, 'app.asar');
    const stagedPath = `${asarPath}${STAGED_SUFFIX}`;
    if (!fs.existsSync(stagedPath)) {
      console.log('[INFO] 没有待应用的暂存补丁包。');
      return;
    }
    if (opts.kill) {
      killAntigravityWindows();
      sleepSync(800);
    }
    const res = replaceFileWithRetry(stagedPath, asarPath);
    if (!res.ok) {
      console.error('[ERROR] 写入 app.asar 失败，请先彻底关闭 Antigravity 客户端后重试:', res.error && res.error.message);
      process.exit(1);
    }
    console.log('[OK] 暂存补丁包已成功应用到 app.asar！');
    if (opts.relaunch) relaunchAntigravityWindows(resourcesDir);
    return;
  }

  if (opts.uninstall) {
    console.log('[1/2] 清理拓展包 Skill 与脚本文件...');
    removeAddonFiles(!opts.purgeData);
    if (!resourcesDir) {
      console.log('[WARN] 未找到 Antigravity app.asar，已仅移除拓展包插件目录。');
      return;
    }
    if (opts.kill && isAntigravityRunning()) {
      console.log('[INFO] 正在结束运行中的 Antigravity 进程...');
      killAntigravityWindows();
      sleepSync(900);
    }
    console.log('[2/2] 正在从 app.asar 无损移除 NEKO_PLANNER_ADDON 注入块（原桌宠与汉化不受影响）...');
    const { asarPath, stagedPath } = buildPatchedAsar(resourcesDir, 'uninstall');
    const rep = replaceFileWithRetry(stagedPath, asarPath);
    if (!rep.ok) {
      console.log(`[STAGED] app.asar 当前被占用，已生成卸载暂存包：${stagedPath}`);
      console.log('请退出 Antigravity 后运行：node setup.cjs --apply-staged');
      process.exit(0);
    }
    console.log('[OK] 卸载完成！原桌宠插件及您的日程数据已保留（如需清空数据可追加 --purge-data）。');
    if (opts.relaunch) relaunchAntigravityWindows(resourcesDir);
    return;
  }

  // Install Flow
  console.log('====================================================');
  console.log('  猫娘日程与番茄钟拓展包 (neko-planner-addon) 安装程序');
  console.log('====================================================');

  console.log('[1/3] 部署 Antigravity Skill 与命令行导入脚本...');
  installAddonFiles();
  console.log(`      已安装至：${ADDON_DEST_DIR}`);

  if (opts.skillOnly) {
    console.log('[OK] 已按 --skill-only 模式完成 Skill 部署（未修改 app.asar）。');
    return;
  }

  if (!resourcesDir) {
    console.error('[ERROR] 未找到 Antigravity 客户端的 resources/app.asar。');
    console.error('请通过 --install-dir "你的路径\\resources" 手动指定。');
    process.exit(1);
  }

  const statusBefore = inspectStatus(resourcesDir);
  if (!statusBefore.baseHudPreloadPatched && !opts.force) {
    console.error('[ERROR] 未检测到原桌宠插件 (antigravity-observer / gemini-neko-cockpit) 的 HUD 补丁！');
    console.error('请先安装原桌宠插件（双击运行 antigravity-observer 的安装脚本），再运行本拓展包安装程序。');
    console.error('（如果你确定仍要强制写入，可附加参数 --force）');
    process.exit(2);
  }

  if (opts.kill && isAntigravityRunning()) {
    console.log('[2/3] 正在关闭运行中的 Antigravity 进程以解除 app.asar 占用...');
    killAntigravityWindows();
    sleepSync(900);
  }

  console.log('[3/3] 正在无损追加注入 NEKO_PLANNER_ADDON 区块并执行 SHA-256 完整性校验...');
  const { asarPath, stagedPath } = buildPatchedAsar(resourcesDir, 'install');
  const rep = replaceFileWithRetry(stagedPath, asarPath);
  if (!rep.ok) {
    console.log('');
    console.log('[STAGED] 检测到 Antigravity 正在运行，已通过校验并暂存补丁包：');
    console.log(`         ${stagedPath}`);
    console.log('你可以选择：');
    console.log('  方式 1：运行 node setup.cjs --kill --relaunch 一键关闭并重启应用');
    console.log('  方式 2：手动退出 Antigravity 后运行 node setup.cjs --apply-staged');
    return;
  }

  const statusAfter = inspectStatus(resourcesDir);
  console.log('');
  console.log('[OK] 猫娘日程与番茄钟拓展包安装成功！');
  console.log(`     - 原桌宠补丁完好: ${statusAfter.baseHudMainPatched && statusAfter.baseHudPreloadPatched}`);
  console.log(`     - 拓展包注入就绪: ${statusAfter.addonMainPatched && statusAfter.addonPreloadPatched}`);
  console.log(`     - 中文汉化保留:   ${statusAfter.zhLocalizationIntact}`);
  if (opts.relaunch) {
    console.log('[INFO] 正在重新启动 Antigravity...');
    relaunchAntigravityWindows(resourcesDir);
  } else {
    console.log('[TIP] 请重启 Antigravity 客户端，然后左键点击右下角猫娘即可打开双 Tab 日程番茄钟对话框！');
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error('[FATAL]', err && err.stack ? err.stack : err);
    process.exit(1);
  }
}
