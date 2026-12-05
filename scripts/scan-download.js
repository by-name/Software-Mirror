#!/usr/bin/env node
/**
 * 扫描高星 CLI 项目，为每个平台只镜像「一个最优资产」，并清理历史遗留的多余资产。
 *
 * 解决的问题（资产爆炸）：
 *   1. 旧的 osOf() 把 .zip / .tar.gz 一律判成 linux，导致 windows 包被记到 linux 名下；
 *   2. 只要命中就全部下载 —— tldr 46 个语言包、ripgrep 34 个（含 .sha256 校验文件）、
 *      rtk 35 个（rtk / rtk-oss / rtk-proxy 三套并存）、fzf 27 个（含 android/freebsd）；
 *   3. 上游换版本后文件名变化，旧文件从不删除，目录体积只增不减；
 *   4. metadata.binaries[os] 被同平台最后一个资产覆盖，与实际落盘文件不一致；
 *   5. curl 没加 -f，下载失败时把 API 的几百字节 JSON 错误页存成了 .exe / .zip
 *      （OpenHands、gemini-cli、Agent-Reach、Win11Debloat 目录里就是这么来的）。
 *
 * 现在的策略：
 *   · 严格分类：平台 / 架构 / 包类型，校验文件、源码包、非桌面平台（android、*bsd）直接丢弃；
 *   · 每个平台（windows / macos / linux，外加无法识别平台的 unknown）只保留一个最优资产，
 *     该资产超限时自动回退到同平台次优候选，而不是整个平台放弃；
 *   · 单项目资产数上限 3（MAX_ASSETS_PER_PROJECT）；
 *   · 单文件 100MB / 单项目 300MB 硬上限 —— GitHub 单文件超 100MB 会直接拒绝 push；
 *   · 每轮按最新 release 重新对齐，落盘后删除不再需要的旧文件（NO_PRUNE=1 可关闭）；
 *   · 已存在且大小一致的直接复用；大小不符（含历史错误页）重新下载，下载后校验大小。
 *
 * 环境变量：
 *   GITHUB_TOKEN              GitHub API token（也用于下载私有资产）
 *   DRY_RUN=true              只打印计划，不下载 / 不写入 / 不删除
 *   NO_PRUNE=1                只选资产、不清理旧文件
 *   TOPN=5                    每轮最多新增项目数（设 0 = 只瘦身不新增）
 *   CAND=20                   候选仓库池大小
 *   MAX_ASSETS_PER_PROJECT=3  单项目资产上限（每平台 1 个）
 *   MAX_ASSET_MB=100          单个资产体积上限（GitHub 单文件硬限制 100MB）
 *   MAX_PROJECT_MB=300        单项目资产总体积上限
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = process.cwd();
const TOKEN = process.env.GITHUB_TOKEN || '';
const DRY = process.env.DRY_RUN === 'true';
const NO_PRUNE = process.env.NO_PRUNE === '1' || process.env.NO_PRUNE === 'true';

const TOPN = intEnv('TOPN', 5, 0);
const CAND = intEnv('CAND', 20);
const MAX_ASSETS = intEnv('MAX_ASSETS_PER_PROJECT', 3);
const MAX_ASSET_BYTES = intEnv('MAX_ASSET_MB', 100) * 1048576;
const MAX_PROJECT_BYTES = intEnv('MAX_PROJECT_MB', 300) * 1048576;

const SKIP_DIRS = new Set(['scripts', 'artifacts', 'stage', 'node_modules']);
const PROTECTED = /^(metadata\.json|.*\.source\.json|README.*|LICEN[CS]E.*|\.gitkeep)$/i;
const OS_ORDER = ['windows', 'macos', 'linux', 'unknown'];

function intEnv(name, def, min = 1) {
  const n = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(n) && n >= min ? n : def;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 日志脱敏：任何报错信息里都不能出现 token */
function redact(s) {
  const msg = String(s && s.message ? s.message : s);
  return TOKEN ? msg.split(TOKEN).join('***') : msg;
}

function curl(args) {
  execFileSync('curl', args, { stdio: ['ignore', 'ignore', 'pipe'] });
}

/** GitHub API，403/429/5xx 退避重试 */
async function gh(url, { allow404 = false } = {}) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'software-mirror-scan',
        ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {})
      }
    });
    if (res.ok) return res.json();
    if (res.status === 404 && allow404) return null;
    if (res.status === 403 || res.status === 429 || res.status >= 500) {
      await sleep(2000 * (attempt + 1));
      continue;
    }
    throw new Error(`GitHub API ${res.status}: ${url}`);
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 资产分类
 * ------------------------------------------------------------------ */

// 校验文件 / 签名 / 清单 / 文档，镜像没有意义
const JUNK = [
  /\.(sha1|sha256|sha512|md5|asc|sig|pem|pub|blockmap|spdx|sbom)$/i,
  /\.intoto\.jsonl$/i,
  /\.(txt|json|ya?ml|toml|ini|cfg)$/i,
  /checksums?/i,
  /^sha\d+sums?$/i,                                   // SHA256SUMS / SHA512SUMS
  /(^|[-_.])(sha\d+|md5|sums?)([-_.]|$)/i,            // tool-sha256.txt / tool.md5 ...
  /\.(ps1|sh|bash|zsh|bat|cmd|py|rb|pl)$/i,           // 安装脚本，不是分发包
  /source[-_. ]?code/i
];

// 非桌面平台，不镜像（否则 fzf 会把 android / freebsd 包也收进来）
const OTHER_OS = /android|iphone|ios|freebsd|openbsd|netbsd|dragonfly|solaris|illumos|plan9/;

/** 平台判定：注意 "darwin" 里含 "win"，必须要求前面有分隔符 */
function osOf(name) {
  const s = name.toLowerCase();
  if (OTHER_OS.test(s)) return null;
  if (/\.(exe|msi)$/.test(s) || /(^|[-_.])win/.test(s) || /windows|pc-windows/.test(s)) return 'windows';
  if (/\.(dmg|pkg)$/.test(s) || /darwin|macos|osx/.test(s) || /(^|[-_.])mac([-_.]|$)/.test(s) || /apple/.test(s)) return 'macos';
  if (/\.(deb|rpm|appimage|snap)$/.test(s) || /linux|musl|gnu/.test(s)) return 'linux';
  return 'unknown';
}

const ARCH_RANK = { x64: 0, universal: 0, arm64: 1, x86: 2, arm: 3, other: 4 };

function archOf(name) {
  const s = name.toLowerCase();
  if (/universal/.test(s)) return 'universal';
  if (/aarch64|arm64/.test(s)) return 'arm64';
  if (/x86_64|amd64|x64/.test(s)) return 'x64';
  if (/i[3-6]86|(^|[-_.])x86([-_.]|$)|386|32-?bit|win32/.test(s)) return 'x86';
  if (/armv[5-8]l?|armhf|armel|(^|[-_.])arm([-_.]|$)/.test(s)) return 'arm';
  if (/loong|riscv|s390|ppc|mips/.test(s)) return 'other';
  return 'x64'; // 未标注架构的桌面资产绝大多数是 x64
}

function kindOf(name) {
  const s = name.toLowerCase();
  if (/\.(tar\.(gz|xz|bz2|zst)|tgz)$/.test(s)) return 'tarball';
  const m = s.match(/\.([a-z0-9]+)$/);
  return m ? m[1] : 'bin'; // yt-dlp_linux 这类裸二进制
}

// 数值越小越优先；缺省 90 表示「认得但不推荐」
const KIND_RANK = {
  windows: { exe: 0, msi: 1, zip: 2, '7z': 3, bin: 4, tarball: 5 },
  macos: { dmg: 0, zip: 1, pkg: 2, tarball: 3, bin: 4, '7z': 5 },
  linux: { appimage: 0, tarball: 1, bin: 2, deb: 3, rpm: 4, zip: 5, '7z': 6 },
  unknown: { zip: 0, tarball: 1, '7z': 2, js: 3, exe: 4, msi: 5, deb: 6, rpm: 7, appimage: 8, bin: 9 }
};

/** 同平台同架构同类型时的微调：windows 优先 msvc 而非 mingw，linux 优先 glibc 而非 musl */
function variantPenalty(os, s) {
  if (os === 'windows' && /(^|[-_.])(gnu|mingw)/.test(s)) return 1;
  if (os === 'linux' && /musl/.test(s)) return 1;
  if (/unsigned|\.pdb$/.test(s)) return 2;
  return 0;
}

function classify(name) {
  const s = name.toLowerCase();
  if (JUNK.some(re => re.test(s))) return null;
  const os = osOf(s);
  if (!os) return null;
  const kind = kindOf(s);
  const arch = archOf(s);
  return {
    name,
    os,
    kind,
    arch,
    rank: (KIND_RANK[os] || {})[kind] ?? 90,
    archRank: ARCH_RANK[arch] ?? 9,
    penalty: variantPenalty(os, s)
  };
}

/** a 是否比 b 更优 */
function better(a, b) {
  if (a.rank !== b.rank) return a.rank < b.rank;
  if (a.archRank !== b.archRank) return a.archRank < b.archRank;
  if (a.penalty !== b.penalty) return a.penalty < b.penalty;
  if (a.name.length !== b.name.length) return a.name.length < b.name.length;
  return a.name < b.name;
}

/**
 * 从 release 资产里挑出「每个平台一个最优资产」。
 * 同平台的首选若超出体积上限，会回退到次优候选（例如 350MB 的 dmg 换成 zip）。
 * 返回 { picks, drops, oversized }，drops 附带原因，方便日志与复盘。
 */
function selectAssets(assets) {
  const byOs = new Map(); // os -> 按优先级降序排好的候选
  const drops = new Map(); // name -> reason（同一资产只记一次）
  const addDrop = (name, reason, kind) => { if (!drops.has(name)) drops.set(name, { name, reason, kind }); };

  for (const asset of assets || []) {
    const info = classify(asset.name);
    if (!info) { addDrop(asset.name, '非二进制 / 非桌面平台', 'junk'); continue; }
    if (!byOs.has(info.os)) byOs.set(info.os, []);
    byOs.get(info.os).push({ info, asset });
  }
  for (const list of byOs.values()) {
    list.sort((a, b) => (better(a.info, b.info) ? -1 : 1));
    list.slice(1).forEach(x => addDrop(x.asset.name, `${x.info.os} 已有更优选择`, 'dup'));
  }

  const picks = [];
  let total = 0;
  let oversized = 0;
  for (const os of OS_ORDER) {
    const list = byOs.get(os) || [];
    if (!list.length) continue;
    if (picks.length >= MAX_ASSETS) {
      addDrop(list[0].asset.name, `超过单项目 ${MAX_ASSETS} 个上限`, 'limit');
      continue;
    }
    for (const item of list) {
      const size = item.asset.size || 0;
      if (size > MAX_ASSET_BYTES) {
        addDrop(item.asset.name, `单文件超过 ${Math.round(MAX_ASSET_BYTES / 1048576)}MB`, 'oversize');
        oversized++;
        continue;
      }
      if (total + size > MAX_PROJECT_BYTES) {
        addDrop(item.asset.name, `项目总体积超过 ${Math.round(MAX_PROJECT_BYTES / 1048576)}MB`, 'oversize');
        oversized++;
        continue;
      }
      total += size;
      picks.push(item);
      break;
    }
  }
  return { picks, drops: [...drops.values()], oversized };
}

/* ------------------------------------------------------------------ *
 * 落盘 / 清理
 * ------------------------------------------------------------------ */

function ensureAsset(dir, asset) {
  const dest = path.join(dir, asset.name);
  if (fs.existsSync(dest) && fs.statSync(dest).size === asset.size) return 'cached';
  const tmp = `${dest}.part`;
  const base = ['-fsSL', '--retry', '3', '--retry-delay', '2', '--max-time', '900', '-o', tmp];

  // 优先走 browser_download_url 直链（公开仓库免鉴权，也不会像
  // api.github.com/repos/*/releases/assets/:id 那样动不动 502 / 返回 JSON 错误页）；
  // 失败且配置了 token 时再用 API 资产地址兜底（私有资产只认这个）。
  const attempts = [{ url: asset.browser_download_url, auth: false }];
  if (TOKEN && asset.url && asset.url !== asset.browser_download_url) {
    attempts.push({ url: asset.url, auth: true });
  }

  let lastErr = null;
  for (const a of attempts) {
    const args = base.slice();
    if (a.auth) args.push('-H', `Authorization: Bearer ${TOKEN}`);
    args.push('-H', 'Accept: application/octet-stream', a.url);
    try {
      curl(args);
      fs.renameSync(tmp, dest);
      const got = fs.statSync(dest).size;
      if (got !== asset.size) {
        fs.rmSync(dest, { force: true });
        throw new Error(`大小不符（${got} ≠ ${asset.size}）`);
      }
      return 'downloaded';
    } catch (e) {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
      lastErr = e;
    }
  }
  throw new Error(redact(lastErr));
}

/** 删除目录内不再需要的文件；metadata.json / source.json / README 之类永远保留 */
function prune(dir, keepNames) {
  const keep = new Set(keepNames);
  const removed = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isFile()) continue;
    if (keep.has(ent.name) || PROTECTED.test(ent.name)) continue;
    const p = path.join(dir, ent.name);
    const size = fs.statSync(p).size;
    if (!DRY) fs.rmSync(p, { force: true });
    removed.push({ name: ent.name, size });
  }
  return removed;
}

function listBinaries(dir) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isFile() && !PROTECTED.test(e.name))
    .map(e => e.name);
}

/* ------------------------------------------------------------------ *
 * 单个项目同步
 * ------------------------------------------------------------------ */

async function syncProject({ name, repo, dir, prev, stars }) {
  const rel = await gh(`https://api.github.com/repos/${repo}/releases/latest`, { allow404: true });
  if (!rel || !rel.tag_name) return { name, status: 'skip', reason: '没有可用 release' };

  const { picks, drops, oversized } = selectAssets(rel.assets);
  if (!picks.length) {
    // 宁可保持原状，也不要把目录清空
    const reason = oversized
      ? `所有平台候选都超过 ${Math.round(MAX_ASSET_BYTES / 1048576)}MB 单文件上限（需调高 MAX_ASSET_MB 或改用 LFS）`
      : '没有可归类的资产（保持原状）';
    return { name, status: 'skip', reason, drops: drops.length };
  }

  const before = fs.existsSync(dir) ? listBinaries(dir).length : 0;
  const results = [];
  let failed = [];

  if (!DRY) {
    fs.mkdirSync(dir, { recursive: true });
    for (const { asset } of picks) {
      try {
        results.push({ file: asset.name, state: ensureAsset(dir, asset) });
      } catch (e) {
        // 单个资产失败不应中断整轮
        results.push({ file: asset.name, state: 'failed', error: redact(e) });
      }
    }
    const ok = picks.filter(p => results.some(r => r.file === p.asset.name && r.state !== 'failed'));
    failed = results.filter(r => r.state === 'failed');
    // 部分失败时既不写 metadata 也不清理，保持上一轮完整状态，下轮重试
    if (failed.length) {
      return {
        name,
        status: 'skip',
        reason: ok.length
          ? `${failed.length}/${picks.length} 个资产下载失败（本轮不改动）`
          : '全部资产下载失败',
        failed
      };
    }

    const binaries = {};
    for (const { info, asset } of ok) {
      binaries[info.os] = {
        file: asset.name,
        size: asset.size,
        url: asset.browser_download_url,
        arch: info.arch
      };
    }
    const meta = {
      releases_link: rel.html_url,
      repo,
      tag: rel.tag_name,
      stars: (prev && prev.stars) || stars || 0,
      fork: false,
      published_at: rel.published_at,
      synced_at: new Date().toISOString(),
      binaries
    };
    fs.writeFileSync(path.join(dir, 'metadata.json'), JSON.stringify(meta, null, 2) + '\n');
  }

  // 有资产下载失败时不清理，避免把某平台的文件删成空白
  const removed = (!DRY && !NO_PRUNE && !failed.length && fs.existsSync(dir))
    ? prune(dir, picks.map(p => p.asset.name))
    : [];

  return {
    name,
    status: prev ? 'refresh' : 'add',
    tag: rel.tag_name,
    before,
    after: picks.length,
    removed: removed.length,
    removedBytes: removed.reduce((s, f) => s + f.size, 0),
    downloaded: results.filter(r => r.state === 'downloaded').length,
    failed,
    dropped: drops.length
  };
}

/* ------------------------------------------------------------------ *
 * 主流程
 * ------------------------------------------------------------------ */

async function main() {
  const targets = [];

  // 1) 已镜像项目：按最新 release 重新对齐 + 瘦身。
  //    旧逻辑只要目录存在就 continue，历史垃圾永远清不掉。
  for (const ent of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
    const dir = path.join(ROOT, ent.name);
    const mp = path.join(dir, 'metadata.json');
    if (!fs.existsSync(mp)) continue; // Electron / Node.js 这类手工目录不动
    let prev = null;
    try { prev = JSON.parse(fs.readFileSync(mp, 'utf8')); } catch { prev = null; }
    if (!prev || !prev.repo) continue;
    targets.push({ name: ent.name, repo: prev.repo, dir, prev });
  }
  const existing = new Set(targets.map(t => t.name));

  // 2) 新项目
  const search = await gh(
    `https://api.github.com/search/repositories?q=stars:%3E1000+topic:cli&sort=stars&order=desc&per_page=${CAND}`
  );
  let fresh = 0;
  for (const r of (search && search.items) || []) {
    if (fresh >= TOPN) break;
    if (r.fork || existing.has(r.name)) continue;
    targets.push({
      name: r.name,
      repo: r.full_name,
      dir: path.join(ROOT, r.name),
      prev: null,
      stars: r.stargazers_count
    });
    existing.add(r.name);
    fresh++;
  }

  console.log(`待处理 ${targets.length} 个项目｜dry=${DRY}｜单项目上限 ${MAX_ASSETS} 个资产\n`);

  const outcomes = [];
  for (const t of targets) {
    try {
      const o = await syncProject(t);
      outcomes.push(o);
      if (o.status === 'skip') {
        console.log(`· ${o.name}：跳过 — ${o.reason}`);
        if (o.failed) o.failed.forEach(f => console.log(`    ! ${f.file}: ${f.error}`));
      } else {
        const delta = o.removed
          ? `，清理 ${o.removed} 个旧文件 -${(o.removedBytes / 1048576).toFixed(1)}MB`
          : '';
        console.log(`${o.status === 'add' ? '+' : '~'} ${o.name} @ ${o.tag}：${o.before} → ${o.after} 个资产${delta}`);
        if (o.failed && o.failed.length) o.failed.forEach(f => console.log(`    ! ${f.file}: ${f.error}`));
      }
    } catch (e) {
      outcomes.push({ name: t.name, status: 'error', reason: redact(e) });
      console.log(`× ${t.name}：${redact(e)}`);
    }
    await sleep(300);
  }

  const added = outcomes.filter(o => o.status === 'add').length;
  const refreshed = outcomes.filter(o => o.status === 'refresh').length;
  const removedFiles = outcomes.reduce((s, o) => s + (o.removed || 0), 0);
  const removedBytes = outcomes.reduce((s, o) => s + (o.removedBytes || 0), 0);
  const totalBefore = outcomes.reduce((s, o) => s + (o.before || 0), 0);
  const totalAfter = outcomes.reduce((s, o) => s + (o.after || 0), 0);

  console.log(
    `\n新增 ${added}｜刷新 ${refreshed}｜资产 ${totalBefore} → ${totalAfter} 个｜清理 ${removedFiles} 个文件 -${(removedBytes / 1048576).toFixed(1)}MB`
  );

  try {
    fs.mkdirSync(path.join(ROOT, 'artifacts'), { recursive: true });
    fs.writeFileSync(
      path.join(ROOT, 'artifacts', 'scan-report.json'),
      JSON.stringify({
        synced_at: new Date().toISOString(),
        added,
        refreshed,
        removedFiles,
        removedBytes,
        assetsBefore: totalBefore,
        assetsAfter: totalAfter,
        outcomes
      }, null, 2) + '\n'
    );
  } catch { /* 报告写不出来不影响主流程 */ }
}

if (require.main === module) {
  main().catch(e => { console.error(e); process.exit(1); });
}

module.exports = { classify, selectAssets, osOf, archOf, kindOf, better };
