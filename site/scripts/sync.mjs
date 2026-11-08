#!/usr/bin/env node
/**
 * Henter markdown fra cederdorffs repos og genererer sider til Starlight.
 *
 *   npm run sync              # hent/opdater repos og generer
 *   npm run sync -- --offline # brug kun cachen (ingen netværk)
 *
 * Læser sources.yml og skriver:
 *   src/content/docs/<forløb>/...   sider med opgaver, lektioner og guides
 *   src/content/docs/slides.md      PDF-slides i dette repo + slide-sites
 *   src/content/docs/repos.md       starter-templates og alle offentlige repos
 *   src/generated/sidebar.json      menuen (læses af astro.config.mjs)
 *   src/generated/site.json         data til forsiden
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import picomatch from 'picomatch';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { visit } from 'unist-util-visit';

const run = promisify(execFile);
const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(SITE, '..');
const DOCS = path.join(SITE, 'src/content/docs');
const GENERATED = path.join(SITE, 'src/generated');
const CACHE = path.join(SITE, '.cache/repos');
const BASE = '/race';
const KEEP = new Set(['index.mdx']); // håndskrevne filer i DOCS, som ikke slettes
const OFFLINE = process.argv.includes('--offline');
const IMAGE_EXT = /\.(png|jpe?g|gif|svg|webp|avif|ico|bmp)$/i;

const manifest = YAML.parse(await fs.readFile(path.join(SITE, 'sources.yml'), 'utf8'));
const OWNER = manifest.owner;
const GH = `https://github.com/${OWNER}`;

// ───────────────────────────────────────────── hjælpere

const slugify = (s) =>
  s
    .toLowerCase()
    .replace(/æ/g, 'ae').replace(/ø/g, 'oe').replace(/å/g, 'aa')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'side';

const toArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const splitSrc = (src) => {
  const i = src.indexOf('/');
  return { repo: src.slice(0, i), file: src.slice(i + 1) };
};
const isGlob = (s) => /[*?[{]/.test(s);
const naturalCompare = (a, b) => a.localeCompare(b, 'da', { numeric: true, sensitivity: 'base' });

/** Første dato i et filnavn (YYYY-MM-DD eller DD-MM-YYYY) som sorterbar streng. */
function dateKey(file) {
  const name = path.basename(file);
  let m = name.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}${m[2]}${m[3]}`;
  m = name.match(/(\d{2})-(\d{2})-(\d{4})/);
  if (m) return `${m[3]}${m[2]}${m[1]}`;
  return '00000000'; // filer uden dato (fx oversigter) først
}

/** Laver et link-objekt ud fra en URL, en tekst eller {label, url}. */
function toLink(item) {
  if (typeof item === 'object') return { label: item.label, url: item.url };
  if (!/^https?:\/\//.test(item)) return { label: item }; // ren tekst
  const m = item.match(/^https:\/\/github\.com\/[^/]+\/([^/#?]+)(?:\/(tree|blob)\/(.+?))?(?:\/branches\/all)?\/?$/);
  if (m) return { label: m[3] ? `${m[1]} · ${m[3]}` : m[1], url: item };
  return { label: item.replace(/^https?:\/\//, '').replace(/\/$/, ''), url: item };
}

async function git(dir, ...args) {
  const { stdout } = await run('git', ['-C', dir, ...args], { maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx], idx);
      }
    }),
  );
  return out;
}

async function githubJson(url) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'race-site-sync' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

// ───────────────────────────────────────────── repos

const repos = new Map(); // navn -> { dir, branch, files: string[] }

async function loadRepo(name) {
  const dir = path.join(CACHE, `${name}.git`);
  const exists = await fs.stat(dir).then(() => true, () => false);
  if (!exists) {
    if (OFFLINE) throw new Error(`${name} findes ikke i cachen`);
    await fs.mkdir(CACHE, { recursive: true });
    await run('git', ['clone', '-q', '--bare', '--filter=blob:limit=200k', `${GH}/${name}.git`, dir]);
  } else if (!OFFLINE) {
    await git(dir, 'fetch', '-q', '--prune', '--filter=blob:limit=200k', 'origin', '+refs/heads/*:refs/heads/*');
  }
  const branch = (await git(dir, 'symbolic-ref', '--short', 'HEAD')).trim();
  const files = (await git(dir, 'ls-tree', '-r', '--name-only', 'HEAD')).split('\n').filter(Boolean);
  return { name, dir, branch, files, fileSet: new Set(files) };
}

// ───────────────────────────────────────────── 1. find alle sider

/** Alle steder i manifestet, hvor der kan stå sider: [{ forloeb, section, entries }] */
const groups = [];
for (const f of manifest.forloeb) {
  for (const s of f.sections) groups.push({ forloeb: f, section: s, entries: s.pages, exclude: s.exclude });
}
groups.push({ forloeb: null, section: { id: 'guides', title: 'Guides' }, entries: manifest.guides ?? [] });

const allSrcs = groups.flatMap((g) => g.entries.map((e) => e.src));
const repoNames = [...new Set(allSrcs.map((s) => splitSrc(s).repo))];
console.log(`Henter ${repoNames.length} repos${OFFLINE ? ' (offline)' : ''} …`);
const failed = [];
await pool(repoNames, 8, async (name) => {
  try {
    repos.set(name, await loadRepo(name));
  } catch (err) {
    failed.push(name);
    console.warn(`  ! ${name}: ${err.message.split('\n')[0]}`);
  }
});

const explicit = new Set(allSrcs.filter((s) => !isGlob(s)));
const claimed = new Set();
const pages = []; // { key, repo, file, forloeb, section, entry, order }

for (const g of groups) {
  const excluded = toArray(g.exclude).map((p) => picomatch(p));
  const list = [];
  for (const entry of g.entries) {
    const { repo, file } = splitSrc(entry.src);
    const r = repos.get(repo);
    if (!r) continue;
    let matches;
    if (isGlob(entry.src)) {
      const isMatch = picomatch(file);
      matches = r.files
        .filter((f) => isMatch(f) && !explicit.has(`${repo}/${f}`))
        .sort(g.section.sort === 'date' ? (a, b) => dateKey(a).localeCompare(dateKey(b)) || naturalCompare(a, b) : naturalCompare);
    } else if (r.fileSet.has(file)) {
      matches = [file];
    } else {
      console.warn(`  ! Findes ikke: ${entry.src}`);
      matches = [];
    }
    for (const f of matches) {
      const key = `${repo}/${f}`;
      if (claimed.has(key) || excluded.some((m) => m(key))) continue;
      claimed.add(key);
      // Mønstre bruger ikke label/noter, medmindre de rammer præcis én fil.
      list.push({ key, repo, file: f, entry: isGlob(entry.src) && matches.length > 1 ? {} : entry });
    }
  }
  if (g.section.sort === 'date') {
    list.sort((a, b) => dateKey(a.file).localeCompare(dateKey(b.file)));
  }
  list.forEach((p, order) => pages.push({ ...p, forloeb: g.forloeb, section: g.section, order }));
}

// ───────────────────────────────────────────── 2. læs indhold, titler og URL'er

function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { data: {}, body: text };
  try {
    return { data: YAML.parse(m[1]) ?? {}, body: text.slice(m[0].length) };
  } catch {
    return { data: {}, body: text.slice(m[0].length) };
  }
}

const plain = (s) =>
  s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/[*_`]/g, '')
    .replace(/^[^\p{L}\p{N}]+/u, '') // emoji/pile foran
    .replace(/\s+/g, ' ')
    .trim();

const usedSlugs = new Set();
await pool(pages, 16, async (p) => {
  const r = repos.get(p.repo);
  const raw = await git(r.dir, 'show', `HEAD:${p.file}`);
  const date = (await git(r.dir, 'log', '-1', '--format=%cs', 'HEAD', '--', p.file)).trim();
  const { data, body } = parseFrontmatter(raw.replace(/^﻿/, ''));
  const tree = fromMarkdown(body, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  const headingText = (n) =>
    plain(body.slice(n.position.start.offset, n.position.end.offset).replace(/^#+\s*|\s*#*\s*$/g, '').replace(/\n[=-]+\s*$/, ''));
  const h1 = tree.children.find((n) => n.type === 'heading' && n.depth === 1);
  let h1Text = h1 ? headingText(h1) : '';
  const removeHeadings = h1 ? [h1] : [];
  // Er H1 bare en dato ("11-05-2026"), bruges første H2 som titel: "Emne · 11-05-2026".
  if (/^\d{1,4}[-./]\d{1,2}[-./]\d{1,4}$/.test(h1Text)) {
    const h2 = tree.children.find((n) => n.type === 'heading' && n.depth === 2 && n.position.start.offset > h1.position.end.offset);
    if (h2) {
      h1Text = `${headingText(h2)} · ${h1Text}`;
      removeHeadings.push(h2);
    }
  }
  const base = path.basename(p.file, path.extname(p.file));
  Object.assign(p, {
    body,
    tree,
    removeHeadings,
    date,
    title: plain(String(data.title ?? '')) || h1Text || p.entry.label || (base.toLowerCase() === 'readme' ? p.repo : base),
  });
});

for (const p of pages) {
  const base = path.basename(p.file, path.extname(p.file));
  let name = slugify(base.toLowerCase() === 'readme' || base.toLowerCase() === 'exercise_guide' || base.toLowerCase() === 'implementation_guide' ? p.repo : base);
  const dir = p.forloeb ? `${p.forloeb.id}/${p.section.id}` : 'guides';
  let slug = `${dir}/${name}`;
  for (let i = 2; usedSlugs.has(slug); i++) slug = `${dir}/${name}-${i}`;
  usedSlugs.add(slug);
  p.slug = slug;
  p.url = `${BASE}/${slug}/`;
}
const byKey = new Map(pages.map((p) => [p.key, p]));

// ───────────────────────────────────────────── 3. omskriv links og billeder

function resolveUrl(url, ctx) {
  url = url.trim();
  if (!url || url.startsWith('#') || /^(mailto|tel|data|javascript):/i.test(url)) return url;

  // Absolutte GitHub-links til filer, der også ligger på sitet.
  const gh = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/#?]+)(?:\/blob\/[^/]+\/([^#?]+))?\/?(#.*)?$/i);
  if (gh && gh[1].toLowerCase() === OWNER.toLowerCase()) {
    const target = gh[3] ? `${gh[2]}/${decodeURIComponent(gh[3])}` : `${gh[2]}/README.md`;
    const hash = gh[3] ? gh[4] ?? '' : gh[4] === '#readme' ? '' : null;
    if (hash !== null && byKey.has(target)) return byKey.get(target).url + hash;
    return url;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('//')) return url;

  // Relative stier i forhold til filen (eller repo-roden ved /).
  const [, pathPart, rest = ''] = url.match(/^([^#?]*)(.*)$/);
  let decoded;
  try { decoded = decodeURIComponent(pathPart); } catch { decoded = pathPart; }
  const repoPath = path.posix.normalize(
    decoded.startsWith('/') ? decoded.slice(1) : path.posix.join(path.posix.dirname(ctx.file), decoded),
  ).replace(/^(\.\.\/)+/, '').replace(/\/$/, '');
  if (!pathPart) return url; // fx "?foo"
  const key = `${ctx.repo}/${repoPath}`;
  if (byKey.has(key)) return byKey.get(key).url + (rest.startsWith('#') ? rest : '');
  if (byKey.has(`${key}/README.md`)) return byKey.get(`${key}/README.md`).url;

  const r = repos.get(ctx.repo);
  const encoded = repoPath.split('/').map(encodeURIComponent).join('/');
  if (IMAGE_EXT.test(repoPath)) {
    // SVG fra raw.githubusercontent vises ikke (forkert content-type), så brug jsDelivr.
    return /\.svg$/i.test(repoPath)
      ? `https://cdn.jsdelivr.net/gh/${OWNER}/${ctx.repo}@${r.branch}/${encoded}`
      : `https://raw.githubusercontent.com/${OWNER}/${ctx.repo}/${r.branch}/${encoded}`;
  }
  const isDir = !r.fileSet.has(repoPath) && r.files.some((f) => f.startsWith(`${repoPath}/`));
  return `${GH}/${ctx.repo}/${isDir ? 'tree' : 'blob'}/${r.branch}/${encoded}${rest}`;
}

function transform(p) {
  const { body, tree } = p;
  const edits = []; // [start, end, replacement]
  const ctx = { repo: p.repo, file: p.file };

  visit(tree, (node) => {
    if (!node.position) return;
    const start = node.position.start.offset;
    const end = node.position.end.offset;
    const src = body.slice(start, end);

    if ((node.type === 'link' || node.type === 'image') && src.endsWith(')')) {
      const open = src.lastIndexOf('](');
      if (open === -1) return;
      const inner = src.slice(open + 2, -1);
      const lead = inner.match(/^\s*/)[0];
      const rawUrl = inner.trimStart().startsWith('<')
        ? inner.trimStart().slice(0, inner.trimStart().indexOf('>') + 1)
        : inner.trimStart().split(/\s/)[0];
      if (!rawUrl) return;
      const bare = rawUrl.replace(/^<|>$/g, '');
      const next = resolveUrl(bare, ctx);
      if (next !== bare) {
        const at = start + open + 2 + lead.length;
        edits.push([at, at + rawUrl.length, next.includes(' ') || next.includes(')') ? `<${next}>` : next]);
      }
    } else if (node.type === 'code' && node.lang === 'mermaid') {
      // Mermaid-diagrammer tegnes i browseren (se head-scriptet i astro.config.mjs).
      const escaped = node.value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      edits.push([start, end, `<pre class="mermaid">\n${escaped}\n</pre>`]);
    } else if (node.type === 'definition') {
      const idx = src.indexOf(node.url);
      const next = resolveUrl(node.url, ctx);
      if (idx !== -1 && next !== node.url) edits.push([start + idx, start + idx + node.url.length, next]);
    } else if (node.type === 'html') {
      let html = src
        .replace(/<link\b[^>]*rel=["']?stylesheet[^>]*>/gi, '')
        .replace(/<style\b[\s\S]*?<\/style>/gi, '')
        .replace(/<script\b[\s\S]*?<\/script>/gi, '');
      html = html.replace(/\b(src|href|srcset)=(["'])(.*?)\2/gi, (all, attr, q, value) =>
        `${attr}=${q}${attr.toLowerCase() === 'srcset' ? value : resolveUrl(value, ctx)}${q}`,
      );
      if (html !== src) edits.push([start, end, html]);
    }
  });

  // Fjern første H1, når den er brugt som titel (Starlight viser titlen selv).
  for (const h of p.removeHeadings) edits.push([h.position.start.offset, h.position.end.offset, '']);

  edits.sort((a, b) => b[0] - a[0]);
  let out = body;
  let lastStart = Infinity;
  for (const [s, e, r] of edits) {
    if (e > lastStart) continue; // overlap (fx link inde i fjernet H1)
    out = out.slice(0, s) + r + out.slice(e);
    lastStart = s;
  }
  return out.replace(/^\s+/, '');
}

// ───────────────────────────────────────────── 4. skriv sider

async function clean() {
  await fs.mkdir(DOCS, { recursive: true });
  for (const name of await fs.readdir(DOCS)) {
    if (!KEEP.has(name)) await fs.rm(path.join(DOCS, name), { recursive: true, force: true });
  }
  await fs.rm(GENERATED, { recursive: true, force: true });
  await fs.mkdir(GENERATED, { recursive: true });
}

async function writePage(slug, frontmatter, body, ext = '.md') {
  const file = path.join(DOCS, `${slug}${ext}`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `---\n${YAML.stringify(frontmatter, { lineWidth: 0 })}---\n\n${body.trim()}\n`);
}

const links = (items) => toArray(items).map(toLink);
const md = {
  link: (l) => (l.url ? `[${l.label.replace(/[[\]|]/g, '')}](${l.url})` : l.label.replace(/\|/g, '/')),
  cell: (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' '),
};

await clean();

for (const p of pages) {
  const r = repos.get(p.repo);
  const e = p.entry;
  const fm = {
    title: p.title,
    sidebar: { label: e.label ?? p.title, order: p.order },
    ...(p.date && { lastUpdated: p.date }),
    source: {
      repo: p.repo,
      path: p.file,
      url: `${GH}/${p.repo}/blob/${r.branch}/${p.file.split('/').map(encodeURIComponent).join('/')}`,
    },
    context: p.forloeb ? `${p.forloeb.short} · ${p.section.title}` : 'Guides',
    ...(e.note && { note: e.note }),
    ...(e.starter && { starter: links(e.starter) }),
    ...(e.solution && { solution: links(e.solution) }),
    ...(e.inline && { inline: true }),
  };
  await writePage(p.slug, fm, transform(p));
}

// Forløbsoversigter
const pagesIn = (fid, sid) => pages.filter((p) => p.forloeb?.id === fid && p.section.id === sid);

for (const f of manifest.forloeb) {
  const out = [];
  if (f.links?.length) out.push(f.links.map((l) => `[${l.label}](${l.url})`).join(' · '), '');
  for (const s of f.sections) {
    const list = pagesIn(f.id, s.id);
    if (!list.length) continue;
    out.push(`## ${s.title}`, '');
    if (s.intro) out.push(s.intro.trim(), '');
    const hasStarter = list.some((p) => p.entry.starter);
    const hasSolution = list.some((p) => p.entry.solution || p.entry.inline);
    if (hasStarter || hasSolution) {
      const cols = ['Side', ...(hasStarter ? ['Starter'] : []), ...(hasSolution ? ['Løsning'] : [])];
      out.push(`| ${cols.join(' | ')} |`, `| ${cols.map(() => '---').join(' | ')} |`);
      for (const p of list) {
        const e = p.entry;
        const row = [`[${md.cell(e.label ?? p.title)}](${p.url})${e.note ? `<br/><small>${md.cell(e.note)}</small>` : ''}`];
        if (hasStarter) row.push(md.cell(links(e.starter).map(md.link).join('<br/>') || '—'));
        if (hasSolution) {
          row.push(md.cell([...links(e.solution).map(md.link), ...(e.inline ? ['Løsningsforslag i opgaven'] : [])].join('<br/>') || '—'));
        }
        out.push(`| ${row.join(' | ')} |`);
      }
    } else {
      for (const p of list) out.push(`- [${p.entry.label ?? p.title}](${p.url})${p.entry.note ? ` · ${p.entry.note}` : ''}`);
    }
    out.push('');
  }
  await writePage(`${f.id}/index`, {
    title: f.title,
    description: f.description,
    sidebar: { label: 'Oversigt', order: -1 },
    tableOfContents: { minHeadingLevel: 2, maxHeadingLevel: 2 },
    context: f.period,
  }, `${f.description ?? ''}\n\n${out.join('\n')}`);
}

// Guides-oversigt: fælles guides + guide-sektioner i forløbene
{
  const sections = [['Fælles guides', pages.filter((p) => !p.forloeb)]];
  for (const f of manifest.forloeb) {
    for (const s of f.sections) if (s.id === 'guides') sections.push([`${f.short}`, pagesIn(f.id, s.id)]);
  }
  const body = sections
    .filter(([, list]) => list.length)
    .map(([title, list]) => [`## ${title}`, '', ...list.map((p) => `- [${p.entry.label ?? p.title}](${p.url}) <small>· ${p.repo}</small>`), ''].join('\n'))
    .join('\n');
  await writePage('guides/index', {
    title: 'Guides',
    description: 'Vejledninger, som flere forløb bruger: GitHub Pages, Git-samarbejde, Supabase, Figma og værktøjer.',
    sidebar: { label: 'Alle guides', order: -1 },
  }, `Vejledninger, som flere forløb bruger. De er ikke opgaver, men noget du slår op i, når du har brug for det.\n\n${body}`);
}

// ───────────────────────────────────────────── 5. slides

async function scrapeSlideSite(site) {
  if (OFFLINE) return [];
  try {
    const html = await (await fetch(site.url)).text();
    const decks = [];
    for (const m of html.matchAll(/<a\b[^>]*href="([^"#]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
      const href = new URL(m[1], site.url).href;
      if (!href.startsWith(site.url) || href === site.url) continue;
      const text = m[2].replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
      const d = text.match(/^(\d{2})\.(\d{2})\.(\d{4})\s+(.*)$/);
      decks.push(d ? { date: `${d[1]}.${d[2]}.${d[3]}`, title: d[4], url: href } : { title: text, url: href });
    }
    return decks;
  } catch (err) {
    console.warn(`  ! Kunne ikke læse ${site.url}: ${err.message}`);
    return [];
  }
}

const pdfs = [];
for (const name of (await fs.readdir(path.join(REPO_ROOT, 'slides'))).sort(naturalCompare)) {
  if (!name.toLowerCase().endsWith('.pdf')) continue;
  const { size } = await fs.stat(path.join(REPO_ROOT, 'slides', name));
  const base = name.replace(/\.pdf$/i, '');
  const title = manifest.slideTitles?.[base] ?? base.replace(/[-_]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
  pdfs.push({ title, file: name, url: `${BASE}/slides/${encodeURIComponent(name)}`, mb: (size / 1024 / 1024).toFixed(1).replace('.', ',') });
}
pdfs.sort((a, b) => naturalCompare(a.title, b.title));

const slideSites = await Promise.all((manifest.slideSites ?? []).map(async (s) => ({ ...s, decks: await scrapeSlideSite(s) })));

{
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const out = [];
  for (const s of slideSites) {
    out.push(`## ${s.title}`, '', `Reveal.js-slides i browseren. [Åbn oversigten](${s.url}).`, '');
    if (s.decks.length) {
      out.push('<div class="deck-list">');
      for (const d of s.decks) {
        out.push(`<a class="deck" href="${esc(d.url)}">${d.date ? `<span class="deck-date">${esc(d.date)}</span>` : ''}<span class="deck-title">${esc(d.title)}</span></a>`);
      }
      out.push('</div>', '');
    }
  }
  out.push('## PDF-slides', '', `${pdfs.length} præsentationer fra tidligere forløb, oplæg og hackathons.`, '');
  out.push('<input type="search" class="slide-filter" placeholder="Filtrér PDF-slides …" aria-label="Filtrér PDF-slides" data-filter=".pdf-grid > a" />', '');
  out.push('<div class="pdf-grid">');
  for (const p of pdfs) {
    out.push(`<a class="pdf-card" href="${esc(p.url)}"><span class="pdf-title">${esc(p.title)}</span><span class="pdf-meta">PDF · ${p.mb} MB</span></a>`);
  }
  out.push('</div>');
  await writePage('slides', {
    title: 'Slides',
    description: 'Slides fra undervisningen: Reveal.js-slides til de aktive forløb og PDF-slides fra tidligere forløb.',
    tableOfContents: { minHeadingLevel: 2, maxHeadingLevel: 2 },
  }, out.join('\n'));
}

// ───────────────────────────────────────────── 6. repos

let apiRepos = [];
if (!OFFLINE) {
  try {
    for (let page = 1; ; page++) {
      const batch = await githubJson(`https://api.github.com/users/${OWNER}/repos?per_page=100&type=owner&sort=pushed&page=${page}`);
      apiRepos.push(...batch);
      if (batch.length < 100) break;
    }
  } catch (err) {
    console.warn(`  ! GitHub API: ${err.message}`);
  }
}
const repoInfo = new Map(apiRepos.map((r) => [r.name, r]));
const demoUrl = (r) => r.homepage || (r.has_pages ? `https://cederdorff.com/${r.name}/` : '');

{
  const out = [
    'Her er de repos, du starter fra, og en liste over alle offentlige repos.',
    'Løsningerne til de enkelte opgaver står på opgavesiderne og i oversigten for hvert forløb.',
    '',
    '## Starter-templates',
    '',
    'Åbn repoet og vælg **Use this template**, så får du din egen kopi.',
    '',
    '| Repo | Bruges til | Beskrivelse |',
    '| --- | --- | --- |',
  ];
  for (const s of manifest.starters ?? []) {
    const info = repoInfo.get(s.repo);
    out.push(`| [${s.repo}](${GH}/${s.repo}) | ${md.cell(s.for)} | ${md.cell(info?.description ?? '')} |`);
  }
  const visible = apiRepos.filter((r) => !r.private && !r.fork && !r.archived);
  if (visible.length) {
    out.push(
      '',
      '## Alle offentlige repos',
      '',
      `${visible.length} repos, nyeste først.`,
      '',
      '<input type="search" class="slide-filter" placeholder="Filtrér repos …" aria-label="Filtrér repos" data-filter=".repo-table tbody tr" />',
      '',
      '<div class="repo-table">',
      '',
      '| Repo | Beskrivelse | Sprog | Opdateret |',
      '| --- | --- | --- | --- |',
    );
    for (const r of visible) {
      const demo = demoUrl(r);
      out.push(
        `| [${r.name}](${r.html_url})${demo ? ` · [demo](${demo})` : ''} | ${md.cell(r.description ?? '')} | ${r.language ?? ''} | ${r.pushed_at?.slice(0, 10) ?? ''} |`,
      );
    }
    out.push('', '</div>');
  }
  await writePage('repos', {
    title: 'Kode og repos',
    description: 'Starter-templates og alle offentlige repos med kode fra undervisningen.',
    tableOfContents: { minHeadingLevel: 2, maxHeadingLevel: 2 },
  }, out.join('\n'));
}

// ───────────────────────────────────────────── 7. menu og forside-data

const sidebar = [
  {
    label: 'Kom i gang',
    items: [
      { label: 'Forside', link: '/' },
      { label: 'Guides', slug: 'guides' },
      { label: 'Slides', slug: 'slides' },
      { label: 'Kode og repos', slug: 'repos' },
    ],
  },
];
for (const f of manifest.forloeb) {
  const items = [{ label: 'Oversigt', slug: f.id }];
  for (const s of f.sections) {
    const list = pagesIn(f.id, s.id);
    if (!list.length) continue;
    // Starlight folder automatisk den gruppe ud, der indeholder den aktuelle side.
    items.push({
      label: s.title,
      collapsed: true,
      items: list.map((p) => ({ label: p.entry.label ?? p.title, slug: p.slug })),
    });
  }
  sidebar.push({ label: f.short, collapsed: f.status !== 'aktiv', items });
}
sidebar.push({
  label: 'Guides',
  collapsed: true,
  items: [{ label: 'Alle guides', slug: 'guides' }, ...pages.filter((p) => !p.forloeb).map((p) => ({ label: p.entry.label ?? p.title, slug: p.slug }))],
});
await fs.writeFile(path.join(GENERATED, 'sidebar.json'), JSON.stringify(sidebar, null, 2));

const site = {
  generated: new Date().toISOString(),
  forloeb: manifest.forloeb.map((f) => ({
    id: f.id,
    title: f.title,
    short: f.short,
    period: f.period,
    status: f.status ?? null,
    description: f.description,
    url: `${BASE}/${f.id}/`,
    pages: pages.filter((p) => p.forloeb?.id === f.id).length,
  })),
  counts: {
    pages: pages.length,
    repos: repoNames.length - failed.length,
    pdfs: pdfs.length,
    decks: slideSites.reduce((n, s) => n + s.decks.length, 0),
  },
};
await fs.writeFile(path.join(GENERATED, 'site.json'), JSON.stringify(site, null, 2));

console.log(`Færdig: ${pages.length} sider fra ${site.counts.repos} repos, ${pdfs.length} PDF-slides, ${site.counts.decks} slide-decks.`);
if (failed.length) {
  console.error(`Fejl i ${failed.length} repos: ${failed.join(', ')}`);
  process.exitCode = 1;
}
