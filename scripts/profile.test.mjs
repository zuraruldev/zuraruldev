import test from 'node:test';
import assert from 'node:assert/strict';
import { activity, generate, request, update } from './profile.mjs';

const readme = 'intro\n<!-- activity:start -->\nold\n<!-- activity:end -->\nfooter';
const repo = { name: 'alpha', private: false, fork: false, stargazers_count: 3, forks_count: 1 };
const event = { public: true, repo: { name: 'owner/alpha' }, type: 'IssuesEvent',
  payload: { action: 'opened', issue: { number: 7, title: '[unsafe](url)' } } };

test('aggregates bytes, not percentages, across pages of public originals only', async () => {
  const get = async path => {
    if (path.endsWith('&page=1')) return Array(97).fill({ ...repo, fork: true }).concat(
      repo, { ...repo, private: true }, { ...repo, private: undefined });
    if (path.endsWith('&page=2')) return [{ ...repo, name: 'beta' }];
    if (path.endsWith('/alpha/languages')) return { JavaScript: 900 };
    if (path.endsWith('/beta/languages')) return { 'C&<>': 100 };
    if (path.includes('/events/public')) return [event];
    if (path.startsWith('/search/issues')) return { total_count: 14, incomplete_results: false };
    assert.fail(path);
  };
  const result = await generate(readme, get);
  assert.match(result.languages, /90.0%/);
  assert.match(result.languages, /width="320.40"/);
  assert.match(result.languages, /C&amp;&lt;&gt;/);
  assert.match(result.overview, />6<\/text>/);
  assert.match(result.overview, />14<\/text>/);
  assert.match(result.readme, /^intro[\s\S]*owner\/alpha#7[\s\S]*footer$/);
  assert.doesNotMatch(result.readme, /old|unsafe/);
});

test('only publishes public, safe activity and suppresses profile pushes', () => {
  const push = { ...event, type: 'PushEvent', payload: { head: 'a'.repeat(40) } };
  const pull = { ...event, type: 'PullRequestEvent', payload: { action: 'merged', number: 9 } };
  const text = activity([{ ...event, public: false }, { ...event, repo: { name: 'a/b](url)' } },
    { ...push, repo: { name: 'zuraruldev/zuraruldev' } }, { ...push, payload: { head: 'bad' } },
    { ...event, type: 'WatchEvent' }, push, pull, event]);
  assert.equal(text.split('\n').length, 3);
  assert.match(text, /commit\/a{40}/);
  assert.match(text, /pull\/9/);
  assert.match(text, /issues\/7/);
});

test('no activity and no language bytes have explicit empty states', async () => {
  const result = await generate(readme, async path => path.startsWith('/search/')
    ? { total_count: 0, incomplete_results: false } : []);
  assert.match(result.readme, /No recent public activity/);
  assert.match(result.languages, /No language data/);
});

test('missing markers and incomplete inputs fail rather than publishing partial data', async () => {
  await assert.rejects(generate(readme, async path => path.includes('/languages') ? [10] : [repo]), /language/i);
  await assert.rejects(generate(readme, async () => [{...repo, name:null}]), /repository/i);
  assert.throws(() => activity({}), /events/i);
  assert.equal(activity([null, {...event, repo: {name: 123}}]), 'No recent public activity.');
  assert.throws(() => update('manual text', 'new'), /markers/);
  await assert.rejects(generate(readme, async path => path.startsWith('/search/')
    ? { incomplete_results: true } : []), /search/i);
  await assert.rejects(request('/users/example', async () => ({ ok: false, status: 403 })), /403/);
  assert.deepEqual(await request('/users/example', async () => Response.json([])), []);
});
