import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import repairAccessibility, { repairHeadingLevels } from './accessibility.js';

function page(body) {
  const dom = new JSDOM(`<!doctype html><body><main>${body}</main></body>`, { url: 'https://allabout.network/x' });
  global.window = dom.window;
  return dom.window.document;
}

test('skipped heading levels are repaired, sizes untouched', () => {
  const doc = page('<h1>A</h1><h2>B</h2><h4>C</h4>');
  repairHeadingLevels(doc.querySelector('main'));
  assert.equal(doc.querySelector('h4').getAttribute('aria-level'), '3');
  assert.equal(doc.querySelector('h2').hasAttribute('aria-level'), false);
});

test('a page with no h1 gets its first heading as level 1', () => {
  const doc = page('<h2>A</h2><h3>B</h3>');
  repairHeadingLevels(doc.querySelector('main'));
  assert.equal(doc.querySelector('h2').getAttribute('aria-level'), '1');
  assert.equal(doc.querySelector('h3').getAttribute('aria-level'), '2');
});

test('a second h1 becomes level 2', () => {
  const doc = page('<h1>A</h1><h1>B</h1>');
  repairHeadingLevels(doc.querySelector('main'));
  assert.equal(doc.querySelectorAll('h1')[1].getAttribute('aria-level'), '2');
});

test('empty links and unlabelled fields are named', () => {
  const doc = page('<h1>t</h1><a href="https://github.com/x/y" title=""></a><input type="text" placeholder="Search FAQs...">');
  repairAccessibility(doc);
  assert.equal(doc.querySelector('a[href]:not(.skip-link)').getAttribute('aria-label'), 'github.com/x/y');
  assert.equal(doc.querySelector('input').getAttribute('aria-label'), 'Search FAQs...');
});

test('skip link added once, landmarks marked', () => {
  const doc = page('<h1>t</h1><div class="bio"></div>');
  repairAccessibility(doc);
  repairAccessibility(doc);
  assert.equal(doc.querySelectorAll('a.skip-link').length, 1);
  assert.equal(doc.querySelector('.bio').getAttribute('role'), 'complementary');
  assert.equal(doc.querySelector('main').id, 'main');
});
