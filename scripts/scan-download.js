const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const ROOT = process.cwd();
const TOKEN = process.env.GITHUB_TOKEN;
const DRY = process.env.DRY_RUN === 'true';
const TOPN = 5;
const CAND = 20;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function gh(url) {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'mirror' }
  });
  if (!res.ok) throw new Error(`API ${res.status}`);
  return res.json();
}

function osOf(f) {
  const s = f.toLowerCase();
  if (/\.exe$|-win|windows/.test(s)) return 'windows';
  if (/\.dmg$|macos|darwin|-mac/.test(s)) return 'macos';
  if (/linux|linux64|\.deb|\.rpm|\.tar\.gz|\.zip/.test(s)) return 'linux';
  return null;
}

(async () => {
  const repos = (await gh(
    `https://api.github.com/search/repositories?q=stars:%3E1000+topic:cli&sort=stars&order=desc&per_page=${CAND}`
  )).items || [];
  let added = 0;
  for (const r of repos) {
    if (added >= TOPN) break;
    if (r.fork || fs.existsSync(path.join(ROOT, r.name))) continue;
    let rel;
    try { rel = await gh(`https://api.github.com/repos/${r.full_name}/releases/latest`); } catch { continue; }
    const assets = (rel.assets || []).filter(a => osOf(a.name));
    if (!assets.length) continue;
    const dir = path.join(ROOT, r.name);
    if (!DRY) fs.mkdirSync(dir, { recursive: true });
    for (const a of assets) {
      const os = osOf(a.name);
      if (!DRY) {
        execFileSync('curl', ['-L', '-o', path.join(dir, a.name), '-H', `Authorization: Bearer ${TOKEN}`, a.url], { stdio: 'ignore' });
      }
    }
    const meta = {
      releases_link: rel.html_url,
      repo: r.full_name,
      tag: rel.tag_name,
      stars: r.stargazers_count,
      fork: false,
      synced_at: new Date().toISOString(),
      binaries: {}
    };
    for (const a of assets) meta.binaries[osOf(a.name)] = { file: a.name, size: a.size, url: a.browser_download_url };
    if (!DRY) fs.writeFileSync(path.join(dir, 'metadata.json'), JSON.stringify(meta, null, 2) + '\n');
    console.log(`+ ${r.name} @ ${rel.tag_name}`);
    added++;
    await sleep(500);
  }
  console.log(`新增 ${added} 个软件`);
})().catch(e => { console.error(e); process.exit(1); });