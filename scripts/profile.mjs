import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const user = 'zuraruldev';
const namePattern = /^(?!\.{1,2}$)[a-z0-9_.-]+$/i;
const natural = n => Number.isSafeInteger(n) && n >= 0;
const sum = numbers => numbers.reduce((a, b) => a + b, 0);

export async function request(path, fetcher = fetch) {
  const token = process.env.GITHUB_TOKEN;
  const response = await fetcher(`https://api.github.com${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`GitHub ${response.status}: ${path}`);
  return response.json();
}

async function repositories(get) {
  const pages = [];
  for (let page = 1; ; page++) {
    const repos = await get(`/users/${user}/repos?type=owner&per_page=100&page=${page}`);
    if (!Array.isArray(repos)) throw new Error('Invalid repository list');
    pages.push(repos);
    if (repos.length < 100) break;
  }
  return pages.flat().filter(repo => repo.private === false && repo.fork === false);
}

async function languages(repos, get) {
  const totals = new Map();
  for (const repo of repos) {
    if (typeof repo.name !== 'string' || !namePattern.test(repo.name) || !natural(repo.stargazers_count) || !natural(repo.forks_count)) {
      throw new Error('Invalid repository');
    }
    const bytes = await get(`/repos/${user}/${repo.name}/languages`);
    if (!bytes || typeof bytes !== 'object' || Array.isArray(bytes)) throw new Error('Invalid language data');
    for (const [name, size] of Object.entries(bytes)) {
      if (!natural(size)) throw new Error('Invalid language size');
      if (size) totals.set(name, (totals.get(name) ?? 0) + size);
    }
  }
  return [...totals].sort((a, b) => b[1] - a[1]);
}

async function count(get, filter) {
  const query = encodeURIComponent(`author:${user} is:public ${filter}`);
  const result = await get(`/search/issues?q=${query}&per_page=1`);
  if (result.incomplete_results !== false || !natural(result.total_count)) {
    throw new Error('Incomplete GitHub search');
  }
  return result.total_count;
}

function describe(event) {
  const repo = event?.repo?.name;
  if (event?.public !== true || typeof repo !== 'string' || repo.toLowerCase() === `${user}/${user}`) return;
  const parts = repo.split('/');
  if (parts.length !== 2 || !parts.every(part => namePattern.test(part))) return;
  const url = `https://github.com/${repo}`;
  const { action, number, issue, head } = event.payload ?? {};
  if (event.type === 'PushEvent' && /^[a-f0-9]{40}$/.test(head)) {
    return `Pushed [\`${head.slice(0, 7)}\`](${url}/commit/${head}) to [${repo}](${url})`;
  }
  if (event.type === 'IssuesEvent' && action === 'opened' && natural(issue?.number)) {
    return `Opened issue [${repo}#${issue.number}](${url}/issues/${issue.number})`;
  }
  if (event.type === 'PullRequestEvent' && ['opened', 'merged'].includes(action) && natural(number)) {
    const verb = action === 'merged' ? 'Merged' : 'Opened';
    return `${verb} pull request [${repo}#${number}](${url}/pull/${number})`;
  }
}

export function activity(events) {
  if (!Array.isArray(events)) throw new Error('Invalid events response');
  const items = events.map(describe).filter(Boolean).slice(0, 5);
  return items.map((line, i) => `${i + 1}. ${line}`).join('\n') || 'No recent public activity.';
}

export function update(readme, text) {
  const start = '<!-- activity:start -->';
  const end = '<!-- activity:end -->';
  const a = readme.indexOf(start);
  const b = readme.indexOf(end);
  if (a < 0 || b <= a || a !== readme.lastIndexOf(start) || b !== readme.lastIndexOf(end)) {
    throw new Error('Missing or invalid activity markers');
  }
  return `${readme.slice(0, a + start.length)}\n${text}\n${readme.slice(b)}`;
}

const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function card(title, subtitle, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="236" viewBox="0 0 400 236" role="img">
  <title>${title}</title>
  <style>
    rect.frame { fill: #fff; stroke: #d1d9e0 }
    text { font: 14px system-ui, sans-serif; fill: #1f2328 }
    .title { font-size: 18px; font-weight: 600; fill: #0969da }
    .note { font-size: 12px; fill: #59636e }
    .value { font-weight: 600; text-anchor: end; font-variant-numeric: tabular-nums }
    @media (prefers-color-scheme: dark) {
      rect.frame { fill: #0d1117; stroke: #3d444d }
      text { fill: #f0f6fc } .title { fill: #58a6ff } .note { fill: #b1bac4 }
    }
  </style>
  <rect class="frame" x=".5" y=".5" width="399" height="235" rx="7"/>
  <text x="22" y="33" class="title">${title}</text>
  <text x="22" y="55" class="note">${subtitle}</text>
${body}
</svg>\n`;
}

function row(label, value, y, x = 22) {
  return `  <text x="${x}" y="${y}">${escape(label)}</text><text x="378" y="${y}" class="value">${value}</text>`;
}

function overview(repos, merged, issues) {
  const stats = [
    ['Original repositories', repos.length],
    ['Stars received', sum(repos.map(r => r.stargazers_count))],
    ['Forks received', sum(repos.map(r => r.forks_count))],
    ['Pull requests merged', merged],
    ['Issues opened', issues],
  ];
  return card('GitHub stats', `@${user} · public contributions`,
    stats.map(([label, value], i) => row(label, value, 89 + i * 31)).join('\n'));
}

function distribution(entries) {
  const colors = ['#3178c6', '#e3b341', '#3fb950', '#a371f7', '#f78166', '#848d97'];
  const bytes = list => sum(list.map(([, size]) => size));
  const total = bytes(entries);
  const groups = entries.length <= 6 ? entries : [...entries.slice(0, 5), ['Other', bytes(entries.slice(5))]];
  const rows = groups.map(([label, size], i) => {
    const y = 99 + i * 23;
    const x = 22 + 356 * bytes(groups.slice(0, i)) / total;
    const width = 356 * size / total;
    const percent = (100 * size / total).toFixed(1);
    return `  <rect x="${x.toFixed(2)}" y="68" width="${width.toFixed(2)}" height="8" fill="${colors[i]}"/>\n` +
      `  <circle cx="27" cy="${y - 5}" r="5" fill="${colors[i]}"/>\n` +
      row(label, `${percent}%`, y, 42);
  });
  return card('Language distribution by file size', 'Public repositories · forks excluded',
    rows.join('\n') || '  <text x="22" y="90">No language data</text>');
}

export async function generate(readme, get = request) {
  const repos = await repositories(get);
  const entries = await languages(repos, get);
  const merged = await count(get, 'is:pr is:merged');
  const issues = await count(get, 'is:issue');
  const events = await get(`/users/${user}/events/public?per_page=100`);
  return {
    readme: update(readme, activity(events)),
    overview: overview(repos, merged, issues),
    languages: distribution(entries),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await generate(await readFile('README.md', 'utf8'));
  await mkdir('generated', { recursive: true });
  await writeFile('generated/overview.svg', result.overview);
  await writeFile('generated/languages.svg', result.languages);
  await writeFile('README.md', result.readme);
}
