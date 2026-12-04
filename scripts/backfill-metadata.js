#!/usr/bin/env node
'use strict';
/**
 * 给 Software-Mirror 补 metadata.json
 * 扫描 ./<软件名>/ 下缺 metadata.json 的目录，
 * 用目录名+文件名版本串搜非 fork 仓库，拉 Release 列表比对 asset 文件名，命中即写 metadata。
 */
const fs = require('fs');
const path = require('path');

const TOKEN = process.env.GITHUB_TOKEN || '';
if (!TOKEN) { console.error('需要 GITHUB_TOKEN'); process.exit(1); }
const H = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  Authorization: `Bearer ${TOKEN}`,
  'User-Agent': 'software-mirror-backfill',
};
const ROOT = process.env.MIRROR_ROOT || process.cwd();
const FORCE = /^(1|true|yes)$/i.test(process.env.FORCE || '');
const DRY = /^(1|true|yes)$/i.test(process.env.DRY_RUN || '');
const TOPN = Number(process.env.TOPN || 8);
const RELN = Number(process.env.RELEASE_PAGES || 2);
const SLEEP = Number(process.env.SLEEP_MS || 2100);

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function gh(url, { allow404 = false } = {}) {
  for (let i = 0; i < 4; i++) {
    const res = await fetch(url, { headers: H });
    if (res.ok) return res.json();
    if (allow404 && res.status === 404) return null;
    const ra = Number(res.headers.get('retry-after') || 0);
    const wait = ra ? ra * 1000 : 1000 * 2 ** i;
    const left = res.headers.get('x-ratelimit-remaining');
    console.warn(`  ! ${res.status} left=${left} → ${wait}ms`);
    if (res.status === 401 || (res.status === 403 && !ra && left === '0')) throw new Error(`配额/鉴权失败 ${res.status}`);
    await sleep(wait);
  }
  return null;
}
const enc = encodeURIComponent;

function baseNames(dir) {
  const b = dir.replace(/[._-]?(cli|bin|binary|app|release|mirror)$/i, '').toLowerCase();
  return [...new Set([b, b.replace(/[-_.][0-9].*$/, ''), b.split(/[-_]/)[0]])].filter(Boolean);
}
function versionOf(files) {
  for (const f of files) {
    const m = f.match(/[._-]v?(\d+\.\d+(?:\.\d+)*(?:[-_.]?(?:rc|beta|alpha|pre)\.?\d*)?)/i);
    if (m) return m[1];
  }
  return null;
}
const OS_R = [['linux',/\blinux\b|unknown-linux|(^|[-_.])(gnu|musl)\b|\.appimage$|\.deb$|\.rpm$|\.run$/i],['macos',/\b(darwin|macos|osx)\b|apple-darwin|apple-?silicon|\.dmg$|\.pkg$/i],['windows',/\b(windows|win32|win64)\b|pc-windows|\.exe$|\.msi$/i]];
function osOf(name){const n=name.toLowerCase();for(const[k,re]of OS_R)if(re.test(n))return k;return null;}

async function findUpstream(dir, files) {
  const ver = versionOf(files);
  const names = baseNames(dir);
  const wanted = new Set(files.filter(f => f !== 'metadata.json' && !f.endsWith('.source.json')));
  for (const nm of names) {
    const queries = ver ? [`${nm} ${ver} in:name`, nm] : [nm];
    for (const q of queries) {
      const j = await gh('https://api.github.com/search/repositories?q=' + enc(q + ' fork:false') + '&sort=stars&order=desc&per_page=' + TOPN);
      const repos = (j && j.items || []).filter(r => !r.fork);
      for (const r of repos) {
        const u = enc(r.full_name);
        const pages = [`https://api.github.com/repos/${u}/releases/latest`];
        for (let p = 1; p <= RELN; p++) pages.push(`https://api.github.com/repos/${u}/releases?per_page=100&page=${p}`);
        for (const url of pages) {
          const data = await gh(url, { allow404: true });
          const list = Array.isArray(data) ? data : (data ? [data] : []);
          for (const rel of list) {
            if (rel.draft) continue;
            const namesHit = (rel.assets || []).map(a => a.name);
            const inter = namesHit.filter(n => wanted.has(n));
            if (inter.length >= 1) return { repo: r, release: rel, matched: inter };
          }
          if (!Array.isArray(data) && data) break;
        }
        await sleep(300);
      }
      await sleep(SLEEP);
    }
  }
  return null;
}

(async () => {
  const dirs = fs.readdirSync(ROOT, { withFileTypes: true })
    .filter(d => d.isDirectory() && !d.name.startsWith('.') && !['scripts','artifacts','stage','node_modules','.github'].includes(d.name))
    .map(d => d.name);
  const todo = dirs.filter(d => FORCE || !fs.existsSync(path.join(ROOT, d, 'metadata.json')));
  console.log(`目录 ${dirs.length}｜待补 ${todo.length}｜dry=${DRY}\n`);
  const ok=[], miss=[];
  for (const dir of todo) {
    const dp = path.join(ROOT, dir);
    const files = fs.readdirSync(dp).filter(f => fs.statSync(path.join(dp,f)).isFile());
    const bins = files.filter(f => f !== 'metadata.json' && !f.endsWith('.source.json'));
    if (!bins.length) { miss.push([dir,'空目录']); continue; }
    console.log(`· ${dir}/ (${bins.length} 个文件, 版本 ${versionOf(bins)||'无'})`);
    const hit = await findUpstream(dir, bins);
    if (!hit) { miss.push([dir,'未匹配到上游']); console.log('  ×'); continue; }
    const metaPath = path.join(dp,'metadata.json');
    let meta = {};
    if (fs.existsSync(metaPath)) try{meta=JSON.parse(fs.readFileSync(metaPath,'utf8'))}catch{}
    const binaries = meta.binaries || {};
    for (const n of hit.matched) { const a=hit.release.assets.find(x=>x.name===n); const os=osOf(n)||'unknown'; binaries[os]={file:n,size:a.size,url:a.browser_download_url}; }
    meta.releases_link = hit.release.html_url;
    meta.repo = hit.repo.full_name;
    meta.tag = hit.release.tag_name;
    meta.stars = hit.repo.stargazers_count;
    meta.fork = false;
    meta.published_at = hit.release.published_at;
    meta.synced_at = new Date().toISOString();
    meta.binaries = binaries;
    if (!DRY) fs.writeFileSync(metaPath, JSON.stringify(meta,null,2)+'\n');
    ok.push(dir); console.log(`  ✓ ${meta.repo} @ ${meta.tag}`);
  }
  if (!DRY) {
    const index = [];
    for (const d of fs.readdirSync(ROOT,{withFileTypes:true})) {
      if(!d.isDirectory()||d.name.startsWith('.')||['scripts','artifacts','stage','node_modules','.github'].includes(d.name))continue;
      const mp=path.join(ROOT,d.name,'metadata.json');
      if(fs.existsSync(mp)){const m=JSON.parse(fs.readFileSync(mp,'utf8'));index.push({name:d.name,releases_link:m.releases_link,tag:m.tag,platforms:Object.keys(m.binaries||{}).sort()});}
    }
    index.sort((a,b)=>a.name.localeCompare(b.name));
    fs.writeFileSync(path.join(ROOT,'metadata.json'), JSON.stringify({synced_at:new Date().toISOString(),count:index.length,projects:index},null,2)+'\n');
  }
  console.log(`\n成功 ${ok.length}｜未匹配 ${miss.length}`);
  miss.forEach(([d,w])=>console.log(`  - ${d}: ${w}`));
  fs.mkdirSync('artifacts',{recursive:true});
  fs.writeFileSync('artifacts/backfill-report.json', JSON.stringify({ok,miss},null,2));
})().catch(e=>{console.error('FATAL',e);process.exit(1);});