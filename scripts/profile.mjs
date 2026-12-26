import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const user = 'zuraruldev';
const namePattern = /^(?!\.{1,2}$)[a-z0-9_.-]+$/i;
const natural = n => Number.isSafeInteger(n) && n >= 0;
const sum = numbers => numbers.reduce((a, b) => a + b, 0);
const dateKey = ms => new Date(ms).toISOString().slice(0, 10);
const dayMs = 86400000;
const execOptions = { timeout: 30000, maxBuffer: 8 * 1024 * 1024 };

const run = promisify(execFile);

function parseJson(raw, label) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON from ${label}`);
  }
}

function validDateString(value) {
  if (typeof value !== 'string') return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && dateKey(time) === value;
}

export async function request(path, execute = run) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) {
    throw new Error('Invalid GitHub path');
  }
  const { stdout } = await execute('gh', ['api', path], execOptions);
  return parseJson(stdout, path);
}

async function repositories(get) {
  const pages = [];
  for (let page = 1; page <= 20; page++) {
    const repos = await get(`/users/${user}/repos?type=owner&per_page=100&page=${page}`);
    if (!Array.isArray(repos)) throw new Error('Invalid repository list');
    pages.push(repos);
    if (repos.length < 100) break;
  }
  return pages.flat().filter(repo => repo && repo.private === false && repo.fork === false);
}

async function languages(repos, get) {
  const totals = new Map();
  for (const repo of repos) {
    if (typeof repo.name !== 'string' || !namePattern.test(repo.name)) {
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

export function streaks(days, today) {
  if (!Array.isArray(days) || !validDateString(today)) {
    throw new Error('Invalid calendar input');
  }
  let total = 0, longest = 0, runLength = 0, lastActive = -Infinity, prevDate = -Infinity;
  for (const entry of days) {
    if (!entry || typeof entry !== 'object') throw new Error('Invalid calendar day');
    const { date, contributionCount: count } = entry;
    const time = validDateString(date) ? Date.parse(date) : NaN;
    if (!natural(count) || !Number.isFinite(time) || date > today || time <= prevDate) {
      throw new Error('Invalid calendar day');
    }
    prevDate = time;
    if (count === 0) continue;
    total += count;
    runLength = time === lastActive + dayMs ? runLength + 1 : 1;
    longest = Math.max(longest, runLength);
    lastActive = time;
  }
  // An unfinished UTC day without contributions does not break yesterday's streak.
  return { total, longest, current: Date.parse(today) - lastActive <= dayMs ? runLength : 0 };
}

async function queryCalendar(year, end, execute = run) {
  const selection = year
    ? `(from:"${year}-01-01T00:00:00Z",to:"${end}T23:59:59Z") {
        contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } }
      }`
    : '{ contributionYears }';
  const query = `query { user(login:"${user}") { contributionsCollection${selection} } }`;
  const { stdout } = await execute('gh', ['api', 'graphql', '-f', `query=${query}`], execOptions);
  const result = parseJson(stdout, 'graphql');
  const collection = result?.data?.user?.contributionsCollection;
  if (!result || result.errors?.length || !collection || typeof collection !== 'object') {
    throw new Error('GitHub calendar query failed');
  }
  return collection;
}

export async function calendar(query = queryCalendar, now = new Date()) {
  const today = dateKey(now.getTime());
  const yearNow = Number(today.slice(0, 4));
  const root = await query();
  const contributionYears = root?.contributionYears;
  if (!Array.isArray(contributionYears) || contributionYears.some(y => !natural(y) || y < 2008 || y > yearNow)) {
    throw new Error('Invalid calendar years');
  }
  const history = [];
  for (const year of [...new Set([...contributionYears, yearNow])].sort((a, b) => a - b)) {
    const end = year === yearNow ? today : `${year}-12-31`;
    const yearData = await query(year, end);
    const data = yearData?.contributionCalendar;
    const first = Date.UTC(year, 0, 1);
    const weeks = data?.weeks;
    if (!Array.isArray(weeks) || weeks.some(week => !week || !Array.isArray(week.contributionDays))) {
      throw new Error(`Incomplete calendar for ${year}`);
    }
    const days = weeks.flatMap(week => week.contributionDays);
    if (days.length !== (Date.parse(end) - first) / dayMs + 1 ||
        days.some((day, i) => day?.date !== dateKey(first + dayMs * i) || !natural(day.contributionCount)) ||
        sum(days.map(day => day.contributionCount)) !== data.totalContributions) {
      throw new Error(`Incomplete calendar for ${year}`);
    }
    history.push(...days);
  }
  return streaks(history, today);
}

async function search(get, filter, options) {
  const query = encodeURIComponent(`author:${user} is:public ${filter}`.trim());
  const result = await get(`/search/issues?q=${query}&${options}`);
  if (!result || typeof result !== 'object' || result.incomplete_results !== false || !natural(result.total_count)) {
    throw new Error('Incomplete GitHub search');
  }
  return result;
}

function validRepo(repo) {
  return typeof repo === 'string' && repo.split('/').length === 2 && repo.split('/').every(part => namePattern.test(part));
}

export async function contributions(get) {
  const projects = new Map();
  const filter = `is:pr is:merged -user:${user}`;
  const ownPrefix = `${user.toLowerCase()}/`;
  for (let page = 1; page <= 10; page++) {
    const result = await search(get, filter, `sort=updated&order=desc&per_page=100&page=${page}`);
    if (!Array.isArray(result.items)) {
      throw new Error('Incomplete project search');
    }
    for (const item of result.items) {
      const repoUrl = item && typeof item.repository_url === 'string' ? item.repository_url : '';
      const repo = repoUrl.match(/^https:\/\/api\.github\.com\/repos\/(.+)$/)?.[1];
      if (!validRepo(repo)) throw new Error('Invalid contribution repository');
      const key = repo.toLowerCase();
      if (!key.startsWith(ownPrefix) && !projects.has(key)) projects.set(key, repo);
    }
    if (projects.size >= 5 || result.items.length < 100 || result.total_count <= 100 * page) break;
  }
  return [...projects.values()].slice(0, 5).map(repo => `- [${repo}](https://github.com/${repo})`).join('\n')
    || 'No public project contributions yet.';
}

const refPattern = /^(?!\.\.)(?!.*\/\.\.)[A-Za-z0-9._/-]{1,80}$/;

function cleanRef(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/^refs\/(?:heads|tags)\//, '');
  return refPattern.test(trimmed) ? trimmed : null;
}

function describe(event) {
  const repo = event?.repo?.name;
  if (event?.public !== true || !validRepo(repo) || repo.toLowerCase() === `${user}/${user}`) return;
  const url = `https://github.com/${repo}`;
  const project = `[\`${repo}\`](${url})`;
  const { action, number, issue, head, ref, ref_type: kind, pull_request: pr, release } = event.payload ?? {};
  if (event.type === 'PushEvent' && typeof head === 'string' && /^[a-f0-9]{40}$/.test(head)) {
    const branch = cleanRef(ref);
    const branchPart = branch ? ` to [\`${branch}\`](${url}/tree/${encodeURI(branch)})` : '';
    return `📦 Pushed [\`${head.slice(0, 7)}\`](${url}/commit/${head})${branchPart} in ${project}`;
  }
  if (event.type === 'WatchEvent' && action === 'started') return `⭐ Starred ${project}`;
  if (event.type === 'ForkEvent') return `🍴 Forked ${project}`;
  if (event.type === 'CreateEvent' && kind === 'repository') return `✨ Created repository ${project}`;
  if (event.type === 'CreateEvent' && (kind === 'branch' || kind === 'tag')) {
    const name = cleanRef(ref);
    const refPart = name ? ` [\`${name}\`](${url}/tree/${encodeURI(name)})` : '';
    return `${kind === 'tag' ? '🏷️' : '🆕'} Created ${kind}${refPart} in ${project}`;
  }
  if (event.type === 'DeleteEvent' && (kind === 'branch' || kind === 'tag')) {
    const name = cleanRef(ref);
    return `🗑️ Deleted ${kind}${name ? ` \`${name}\`` : ''} in ${project}`;
  }
  if (event.type === 'ReleaseEvent' && action === 'published') {
    const tag = cleanRef(release?.tag_name);
    if (!tag) return;
    return `🚀 Published release [\`${tag}\`](${url}/releases/tag/${encodeURI(tag)}) in ${project}`;
  }
  const verbs = new Map([['opened', 'Opened'], ['closed', 'Closed'], ['reopened', 'Reopened'], ['merged', 'Merged']]);
  if (event.type === 'IssuesEvent' && verbs.has(action) && natural(issue?.number) && issue.number > 0) {
    return `❗️ ${verbs.get(action)} issue [\`${repo}#${issue.number}\`](${url}/issues/${issue.number})`;
  }
  if (event.type === 'IssueCommentEvent' && action === 'created' && natural(issue?.number) && issue.number > 0) {
    const segment = issue.pull_request ? 'pull' : 'issues';
    return `💬 Commented on [\`${repo}#${issue.number}\`](${url}/${segment}/${issue.number})`;
  }
  const id = number ?? pr?.number;
  if (!natural(id) || id === 0) return;
  const link = `[\`${repo}#${id}\`](${url}/pull/${id})`;
  if (event.type === 'PullRequestEvent' && verbs.has(action)) return `🔀 ${verbs.get(action)} pull request ${link}`;
  if (event.type === 'PullRequestReviewEvent') return `👀 Reviewed ${link}`;
  if (event.type === 'PullRequestReviewCommentEvent') return `💬 Commented on ${link}`;
}

export function activity(events) {
  if (!Array.isArray(events)) throw new Error('Invalid events response');
  const items = [...new Set(events.map(describe).filter(Boolean))].slice(0, 15);
  return items.map((line, i) => `${i + 1}. ${line}`).join('\n') || 'No recent public activity.';
}

export function update(readme, text, section = 'activity') {
  const start = `<!-- ${section}:start -->`;
  const end = `<!-- ${section}:end -->`;
  const a = readme.indexOf(start);
  const b = readme.indexOf(end);
  if (a < 0 || b <= a || a !== readme.lastIndexOf(start) || b !== readme.lastIndexOf(end)) {
    throw new Error(`Missing or invalid ${section} markers`);
  }
  return `${readme.slice(0, a + start.length)}\n${text}\n${readme.slice(b)}`;
}

const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function card(title, subtitle, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="236" viewBox="0 0 400 236" role="img">
  <title>${title}</title>
  <style>
    text { font: 14px system-ui, sans-serif; fill: #1f2328 }
    .title { font-size: 18px; font-weight: 600; fill: #0969da }
    .note { font-size: 12px; fill: #59636e }
    .value { font-weight: 600; text-anchor: end; font-variant-numeric: tabular-nums }
    @media (prefers-color-scheme: dark) {
      text { fill: #f0f6fc } .title { fill: #58a6ff } .note { fill: #b1bac4 }
    }
  </style>
  <text x="22" y="33" class="title">${title}</text>
  <text x="22" y="55" class="note">${subtitle}</text>
${body}
</svg>\n`;
}

function row(label, value, y, x = 22) {
  return `  <text x="${x}" y="${y}">${escape(label)}</text><text x="378" y="${y}" class="value">${value}</text>`;
}

function overview(repos, issuesAndPRs, { total, longest, current }) {
  const days = n => `${n.toLocaleString('en-US')} ${n === 1 ? 'day' : 'days'}`;
  const stats = [
    ['Original repositories', repos.length],
    ['Longest streak', days(longest)],
    ['Current streak', days(current)],
    ['Issues & pull requests opened', issuesAndPRs.toLocaleString('en-US')],
    ['Total contributions', total.toLocaleString('en-US')],
  ];
  return card('GitHub stats', `@${user} · all-time activity`,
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

export async function generate(readme, get = request, loadStats = calendar) {
  const repos = await repositories(get);
  const entries = await languages(repos, get);
  const issues = await search(get, 'is:issue', 'per_page=1');
  const pulls = await search(get, 'is:pr', 'per_page=1');
  const issuesAndPRs = issues.total_count + pulls.total_count;
  const projects = await contributions(get);
  const events = await get(`/users/${user}/events/public?per_page=100`);
  const withProjects = update(readme, projects, 'contributions');
  return {
    readme: update(withProjects, activity(events)),
    overview: overview(repos, issuesAndPRs, await loadStats()),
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
