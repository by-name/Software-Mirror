const fs = require('fs');
const path = require('path');
const ROOT = process.cwd();
const TOKEN = process.env.GITHUB_TOKEN;
const DRY = process.env.DRY_RUN === 'true';
const FORCE = process.env.FORCE === 'true';
const SLEEP = 2100;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function gh(url, opt = {}) {
  for (let i = 0; i < 4; i++) {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'software-mirror-ci'
      }
    });
    if (res.ok) return res.json();
    if (res.status === 404 && opt.allow404) return null;
    if (res.status === 403 || res.status === 429) {
      await sleep(SLEEP * (i + 1));
      continue;
    }
    throw new Error(`GitHub API ${res.status} ${url}`);
  }
  return null;
}

function verOf(files) {
  for (const f of files) {
    const m = f.match(/v?(\d+\.\d+(?:\.\d+)?)/);
    if (m) return m[1];
  }
  return '';
}
function osOf(f) {
  const s = f.toLowerCase();
  if (/\.exe$|-win|windows|win32|win64/.test(s)) return 'windows';
  if (/\.dmg$|\.app|macos|darwin|-mac/.test(s)) return 'macos';
  if (/linux|linux64|-gnu|-musl|\.deb|\.rpm|\.tar\.gz|\.zip/.test(s)) return 'linux';
  return 'unknown';
}

async function findUpstream(name, files) {
  const ver = verOf(files);
  const queries = [name, `${name} ${ver}`.trim()].filter(Boolean);
  for (const q of queries) {
    const data = await gh(
      `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=20`
    );
    const repos = (data?.items || []).filter(r => !r.fork);
    for (const repo of repos) {
      const rel = await gh(
        `https://api.github.com/repos/${repo.full_name}/releases/latest`,
        { allow404: true }
      );
      const list = rel ? [rel] : [];
      if (!rel) {
        const all = await gh(
          `https://api.github.com/repos/${repo.full_name}/releases?per_page=20`,
          { allow404: true }
        );
        list.push(...(Array.isArray(all) ? all : []));
      }
      for (const r of list) {
        if (r.draft) continue;
        const assets = r.assets || [];
        const matched = files.filter(f => assets.some(a => a.name === f));
        if (matched.length) return { repo, release: r, matched };
      }
      await sleep(300);
    }
    await sleep(SLEEP);
  }
  return null;
}

(async () => {
  const dirs = fs.readdirSync(ROOT, { withFileTypes: true })
    .filter(d => d.isDirectory() && !d.name.startsWith('.') &&
      !['scripts', 'artifacts', 'stage', 'node_modules', '.github'].includes(d.name))
    .map(d => d.name);
  const todo = dirs.filter(d => FORCE || !fs.existsSync(path.join(ROOT, d, 'metadata.json')));
  console.log(`目录 ${dirs.length}｜待补 ${todo.length}｜dry=${DRY}\n`);
  const ok = [], miss = [];

  for (const dir of todo) {
    const dp = path.join(ROOT, dir);
    const files = fs.readdirSync(dp).filter(f => fs.statSync(path.join(dp, f)).isFile());
    const bins = files.filter(f => f !== 'metadata.json' && !f.endsWith('.source.json'));
    if (!bins.length) { miss.push([dir, '空目录']); continue; }
    console.log(`· ${dir}/ (${bins.length} 文件, 版本 ${verOf(bins) || '无'})`);
    const hit = await findUpstream(dir, bins);
    if (!hit) { miss.push([dir, '未匹配到上游']); console.log('  ×'); continue; }
    const metaPath = path.join(dp, 'metadata.json');
    let meta = {};
    if (fs.existsSync(metaPath)) {
      try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch {}
    }
    const binaries = meta.binaries || {};
    for (const n of hit.matched) {
      const a = hit.release.assets.find(x => x.name === n);
      const os = osOf(n);
      binaries[os] = { file: n, size: a.size, url: a.browser_download_url };
    }
    meta.releases_link = hit.release.html_url;
    meta.repo = hit.repo.full_name;
    meta.tag = hit.release.tag_name;
    meta.stars = hit.repo.stargazers_count;
    meta.fork = false;
    meta.published_at = hit.release.published_at;
    meta.synced_at = new Date().toISOString();
    meta.binaries = binaries;
    if (!DRY) fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n');
    ok.push(dir);
    console.log(`  ✓ ${meta.repo} @ ${meta.tag}`);
  }

  if (!DRY) {
    const index = [];
    for (const d of fs.readdirSync(ROOT, { withFileTypes: true })) {
      if (!d.isDirectory() || d.name.startsWith('.') ||
        ['scripts', 'artifacts', 'stage', 'node_modules', '.github'].includes(d.name)) continue;
      const mp = path.join(ROOT, d.name, 'metadata.json');
      if (fs.existsSync(mp)) {
        const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
        index.push({
          name: d.name,
          releases_link: m.releases_link,
          tag: m.tag,
          platforms: Object.keys(m.binaries || {}).sort()
        });
      }
    }
    index.sort((a, b) => a.name.localeCompare(b.name));
    fs.writeFileSync(path.join(ROOT, 'metadata.json'),
      JSON.stringify({ synced_at: new Date().toISOString(), count: index.length, projects: index }, null, 2) + '\n');
  }

  console.log(`\n成功 ${ok.length}｜未匹配 ${miss.length}`);
  miss.forEach(([d, w]) => console.log(`  - ${d}: ${w}`));
  fs.mkdirSync('artifacts', { recursive: true });
  fs.writeFileSync('artifacts/backfill-report.json', JSON.stringify({ ok, miss }, null, 2));
})().catch(e => { console.error('FATAL', e); process.exit(1); });