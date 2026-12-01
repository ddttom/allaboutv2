import { test } from 'node:test';
import assert from 'node:assert/strict';
import { finaliseJsonLd, addStableIds } from './jsonHandler.js';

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
