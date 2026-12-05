import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  finaliseJsonLd, addStableIds, lastModifiedFor, contentOpsDates,
} from './jsonHandler.js';

const origin = 'https://allabout.network';

test('a value holding quotes cannot break the JSON', () => {
  const tpl = { '@graph': [{ '@type': 'Article', description: '$meta:longdescription$' }] };
  const cfg = { '$meta:longdescription$': 'the so-called "intelligent" systems \\ end' };
  const out = finaliseJsonLd(tpl, cfg, origin);
  assert.equal(out['@graph'][0].description, cfg['$meta:longdescription$']);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(out)));
});

test('unresolved tokens are dropped, not published', () => {
  const tpl = { '@graph': [{ '@type': 'Organization', name: '$company:name$', logo: '$company:logo$' }] };
  const out = finaliseJsonLd(tpl, { '$company:name$': 'CogNovaMX' }, origin);
  assert.equal(out['@graph'][0].name, 'CogNovaMX');
  assert.equal('logo' in out['@graph'][0], false);
});

test('organisation, website and person get one stable id', () => {
  const tpl = {
    '@graph': [{
      '@type': 'Article',
      author: { '@type': 'Person', name: 'Cate Nisbet' },
      publisher: { '@type': 'Organization', name: 'CogNovaMX' },
      isPartOf: { '@type': 'WebSite', name: 'allabout.network' },
    }],
  };
  const a = addStableIds(JSON.parse(JSON.stringify(tpl)), origin)['@graph'][0];
  assert.equal(a.publisher['@id'], `${origin}/#organization`);
  assert.equal(a.isPartOf['@id'], `${origin}/#website`);
  assert.equal(a.author['@id'], `${origin}/#person-cate-nisbet`);
});

test('an existing id is kept', () => {
  const out = addStableIds({ '@type': 'Organization', '@id': 'x' }, origin);
  assert.equal(out['@id'], 'x');
});

test('nothing left to publish returns null so no empty block is added', () => {
  assert.equal(finaliseJsonLd({ '@graph': [] }, {}, origin), null);
  assert.equal(finaliseJsonLd({}, {}, origin), null);
});

const index = {
  data: [
    { path: '/', lastModified: '1765370665' },
    { path: '/blogs/post', lastModified: 1700000000 },
    { path: '/blogs/no-date', lastModified: '' },
  ],
};

test('the page date comes from query-index lastModified (Unix seconds)', () => {
  assert.equal(lastModifiedFor(index, '/').toISOString(), new Date(1765370665 * 1000).toISOString());
  assert.equal(lastModifiedFor(index, '/blogs/post').toISOString(), new Date(1700000000 * 1000).toISOString());
});

test('a trailing slash, .html or query string still matches the indexed path', () => {
  const want = new Date(1700000000 * 1000).toISOString();
  assert.equal(lastModifiedFor(index, '/blogs/post/').toISOString(), want);
  assert.equal(lastModifiedFor(index, '/blogs/post.html').toISOString(), want);
  assert.equal(lastModifiedFor(index, '/blogs/post?x=1').toISOString(), want);
});

test('an unindexed page or an empty lastModified gives no date', () => {
  assert.equal(lastModifiedFor(index, '/blogs/missing'), null);
  assert.equal(lastModifiedFor(index, '/blogs/no-date'), null);
  assert.equal(lastModifiedFor(null, '/'), null);
});

test('content ops dates are set from the reference date, not the view time', () => {
  const ref = new Date('2025-01-10T00:00:00.000Z');
  const co = contentOpsDates({ 'co:language': 'en' }, ref, 300, 365);
  assert.equal(co['co:publisheddatetime'], '2025-01-10T00:00:00.000Z');
  assert.equal(co['co:startdatetime'], '2025-01-10T00:00:00.000Z');
  assert.equal(co['co:reviewdatetime'], '2025-11-06T00:00:00.000Z');
  assert.equal(co['co:expirydatetime'], '2026-01-10T00:00:00.000Z');
  assert.equal(co['co:language'], 'en');
});

test('dates the page already declares are kept', () => {
  const ref = new Date('2025-01-10T00:00:00.000Z');
  const co = contentOpsDates({ 'co:publisheddatetime': '2024-05-01T00:00:00.000Z' }, ref, 300, 365);
  assert.equal(co['co:publisheddatetime'], '2024-05-01T00:00:00.000Z');
});

test('with no reference date no date field is invented', () => {
  const co = contentOpsDates({ 'co:language': 'en' }, null, 300, 365);
  assert.deepEqual(Object.keys(co), ['co:language']);
});
