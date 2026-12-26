import test from 'node:test';
import assert from 'node:assert/strict';
import { activity, generate, request, update, streaks, calendar, contributions } from './profile.mjs';

const readme = 'intro\n<!-- contributions:start -->\nold links\n<!-- contributions:end -->\n<!-- activity:start -->\nold\n<!-- activity:end -->\nfooter';
const stats = async () => ({total: 623, current: 2, longest: 6});
const day = (date, contributionCount) => ({date, contributionCount});
const merged = repo => ({repository_url:`https://api.github.com/repos/${repo}`});

test('streaks join years and leap days, tolerate today, and end after a gap', () => {
  const days = [day('2024-02-28',2),day('2024-02-29',3),day('2024-03-01',1),
    day('2024-12-31',4),day('2025-01-01',8),day('2025-01-02',0)];
  assert.deepEqual(streaks(days,'2025-01-02'), {total:18,current:2,longest:3});
  assert.deepEqual(streaks(days,'2025-01-03'), {total:18,current:0,longest:3});
  assert.deepEqual(streaks([], '2025-01-03'),{total:0,current:0,longest:0});
  assert.deepEqual(streaks([day('2025-01-03',2)], '2025-01-03'),{total:2,current:1,longest:1});
  assert.throws(()=>streaks([day('2025-01-03',-1)],'2025-01-03'),/calendar/);
  assert.throws(()=>streaks([day('2025-01-03',1)], undefined),/calendar/);
  assert.throws(()=>streaks([day('2025-01-03',1), day('2025-01-03',1)], '2025-01-03'),/calendar/);
  assert.throws(()=>streaks([null], '2025-01-03'),/calendar/);
});

test('calendar validates complete per-year data aligned with UTC calendar dates', async () => {
  const now = new Date('2025-01-01T00:05:00Z');
  const query = async (year) => {
    if (!year) return {contributionYears:[2025,2024]};
    const contributionDays = Array.from({length:year===2024?366:1},(_,i)=>day(
      new Date(Date.UTC(year,0,i+1)).toISOString().slice(0,10),1));
    return {contributionCalendar:{weeks:[{contributionDays}],totalContributions:contributionDays.length}};
  };
  assert.deepEqual(await calendar(query,now),{total:367,current:367,longest:367});
  await assert.rejects(calendar(async year=>year?{contributionCalendar:{weeks:[],totalContributions:2}}:query(),now),/calendar/);
  await assert.rejects(calendar(async year=>year?null:query(),now),/calendar/);
});

test('project links are discovered, deduplicated and limited to external public projects', async () => {
  const get = async path => {
    assert.match(decodeURIComponent(path),/is:pr is:merged/);
    const items = ['org/repo','org/Repo','zuraruldev/example','other/name'].map(merged);
    return {items, total_count:items.length,incomplete_results:false};
  };
  assert.equal(await contributions(get),'- [org/repo](https://github.com/org/repo)\n- [other/name](https://github.com/other/name)');
  await assert.rejects(contributions(async()=>({items:[merged('evil/a](')],total_count:1,incomplete_results:false})),/repository/);
});
const repo = { name: 'alpha', private: false, fork: false, stargazers_count: 3, forks_count: 1 };
const event = { public: true, repo: { name: 'owner/alpha' }, type: 'IssuesEvent',
  payload: { action: 'opened', issue: { number: 7, title: '[unsafe](url)' } } };

test('aggregates bytes, not percentages, across pages of public originals only', async () => {
  const get = async path => {
    if (path.startsWith('/users/') && path.endsWith('&page=1')) return Array(97).fill({ ...repo, fork: true }).concat(
      repo, { ...repo, private: true }, { ...repo, private: undefined });
    if (path.endsWith('&page=2')) return [{ ...repo, name: 'beta' }];
    if (path.endsWith('/alpha/languages')) return { JavaScript: 900 };
    if (path.endsWith('/beta/languages')) return { 'C&<>': 100 };
    if (path.includes('/events/public')) return [event];
    if (path.startsWith('/search/issues')) {
      if (path.includes('merged')) return {total_count:1, incomplete_results:false,items:[merged('external/demo')]};
      assert.match(decodeURIComponent(path), /is:(issue|pr)/);
      return { total_count: decodeURIComponent(path).includes('is:issue') ? 5 : 9, incomplete_results: false };
    }
    assert.fail(path);
  };
  const result = await generate(readme, get, stats);
  assert.deepEqual(await generate(result.readme, get, stats), result);
  assert.match(result.readme, /external\/demo/);
  assert.doesNotMatch(result.readme, /merged PRs/);
  assert.match(result.languages, /90.0%/);
  assert.match(result.languages, /width="320.40"/);
  assert.match(result.languages, /C&amp;&lt;&gt;/);
  assert.match(result.overview, />6 days<\/text>/);
  assert.match(result.overview, />2 days<\/text>/);
  assert.match(result.overview, />623<\/text>/);
  assert.doesNotMatch(result.overview, /Stars received|Forks received|class="frame"/);
  assert.doesNotMatch(result.languages, /class="frame"/);
  assert.match(result.overview, />14<\/text>/);
  assert.match(result.readme, /^intro[\s\S]*owner\/alpha#7[\s\S]*footer$/);
  assert.doesNotMatch(result.readme, /old|unsafe/);
});

test('only publishes public, safe activity up to 15 items and suppresses profile pushes', () => {
  const push = { ...event, type: 'PushEvent', payload: { head: 'a'.repeat(40), ref: 'refs/heads/main' } };
  const pull = { ...event, type: 'PullRequestEvent', payload: { action: 'merged', number: 9 } };
  const branch = { ...event, type: 'CreateEvent', payload: { ref_type: 'branch', ref: 'feat/test' } };
  const fork = { ...event, type: 'ForkEvent', payload: {} };
  const release = { ...event, type: 'ReleaseEvent', payload: { action: 'published', release: { tag_name: 'v1.2.0' } } };
  const del = { ...event, type: 'DeleteEvent', payload: { ref_type: 'branch', ref: 'old-branch' } };
  const text = activity([{ ...event, public: false }, { ...event, repo: { name: 'a/b](url)' } },
    { ...push, repo: { name: 'zuraruldev/zuraruldev' } }, { ...push, payload: { head: 'bad' } },
    { ...event, type: 'WatchEvent', payload: { action: 'started' } }, push, branch, fork, release, del, pull, event]);
  assert.equal(text.split('\n').length, 8);
  assert.match(text, /Starred/);
  assert.match(text, /commit\/a{40}.*tree\/main/);
  assert.match(text, /Created branch.*feat\/test/);
  assert.match(text, /Forked/);
  assert.match(text, /Published release.*v1\.2\.0/);
  assert.match(text, /Deleted branch `old-branch`/);
  assert.match(text, /pull\/9/);
  assert.match(text, /issues\/7/);

  const many = Array.from({ length: 20 }, (_, i) => ({
    ...event,
    type: 'PushEvent',
    payload: { head: String(i).padStart(40, 'b'), ref: 'refs/heads/main' },
  }));
  assert.equal(activity(many).split('\n').length, 15);
});

test('no activity and no language bytes have explicit empty states', async () => {
  const result = await generate(readme, async path => path.startsWith('/search/')
    ? { total_count: 0, incomplete_results: false, items: [] } : [], stats);
  assert.match(result.readme, /No recent public activity/);
  assert.match(result.languages, /No language data/);
});

test('missing markers and incomplete inputs fail rather than publishing partial data', async () => {
  await assert.rejects(generate(readme, async path => path.includes('/languages') ? [10] : [repo]), /language/i);
  await assert.rejects(generate(readme, async () => [{...repo, name:null}]), /repository/i);
  assert.throws(() => activity({}), /events/i);
  assert.equal(activity([null, {...event, repo: {name: 123}}]), 'No recent public activity.');
  assert.throws(() => update('manual text', 'new', 'contributions'), /contributions markers/);
  await assert.rejects(request('https://evil.example'), /Invalid GitHub path/);
  await assert.rejects(request('//evil.example'), /Invalid GitHub path/);
  await assert.rejects(generate(readme, async path => path.startsWith('/search/')
    ? { incomplete_results: true } : []), /search/i);
  await assert.rejects(request('/users/example', async () => { throw new Error('403'); }), /403/);
  assert.deepEqual(await request('/users/example', async (binary, args) => {
    assert.equal(binary, 'gh');
    assert.deepEqual(args, ['api','/users/example']);
    return {stdout:'[]'};
  }), []);
});
