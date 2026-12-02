import { describe, test, expect } from 'vitest';
import {
  buildJsonLd,
  injectJsonLd,
  injectHeadDefaults,
  removeEmptyJsonLd,
  decodeHtmlEntities,
  personId,
  ORGANISATION_CONFIG,
  CSP,
  resolveSiteRedirect,
  SITE_REDIRECTS,
} from './cloudflare-worker.js';

describe('stable structured-data identifiers', () => {
  test('publisher, website and author carry one @id each', () => {
    const ld = buildJsonLd({ title: 'T', author: 'Tom Cranstoun' }, 'allabout.network');
    expect(ld.publisher['@id']).toBe(ORGANISATION_CONFIG.id);
    expect(ld.publisher.logo.url).toBe(ORGANISATION_CONFIG.logo);
    expect(ld.isPartOf['@id']).toBe(ORGANISATION_CONFIG.websiteId);
    expect(ld.isPartOf.publisher['@id']).toBe(ORGANISATION_CONFIG.id);
    expect(ld.author['@id']).toBe('https://allabout.network/#person-tom-cranstoun');
  });

  test('the organisation carries its registered address, and the website names its publisher and author', () => {
    const ld = buildJsonLd({ title: 'T' }, 'allabout.network');
    expect(ld.publisher.address.postalCode).toBe('YO23 3TS');
    expect(ld.isPartOf.publisher.name).toBe(ORGANISATION_CONFIG.name);
    expect(ld.isPartOf.author['@id']).toBe(ORGANISATION_CONFIG.id);
  });

  test('the same name always yields the same person @id', () => {
    expect(personId('Cate Nisbet')).toBe(personId('  cate  nisbet '));
  });

  test('entities are reused identically across hostnames of the same site', () => {
    const a = buildJsonLd({ title: 'A', author: 'X Y' }, 'allabout.network');
    const b = buildJsonLd({ title: 'B', author: 'X Y' }, 'allabout.network');
    expect(a.publisher['@id']).toBe(b.publisher['@id']);
    expect(a.author['@id']).toBe(b.author['@id']);
  });
});

describe('injectJsonLd with the origin placeholder', () => {
  const html = '<html><head><meta property="og:title" content="It&#x27;s &quot;fine&quot;">'
    + '<meta name="jsonld" content="article">'
    + '<script type="application/ld+json" data-error="error in json-ld"></script>'
    + '</head><body></body></html>';

  test('removes the empty placeholder and decodes entities', () => {
    const out = injectJsonLd(html, 'allabout.network');
    expect(out).not.toContain('data-error');
    const m = out.match(/<script type="application\/ld\+json">(.*?)<\/script>/s);
    const parsed = JSON.parse(m[1]);
    expect(parsed.headline).toBe('It\'s "fine"');
  });

  test('removeEmptyJsonLd leaves blocks with content alone', () => {
    const s = '<script type="application/ld+json">{"a":1}</script>';
    expect(removeEmptyJsonLd(s)).toBe(s);
  });

  test('decodeHtmlEntities handles numeric and named entities', () => {
    expect(decodeHtmlEntities('a &amp; b &#x27;c&#39;')).toBe("a & b 'c'");
  });
});

describe('head defaults', () => {
  test('adds colour-scheme and lang once', () => {
    const out = injectHeadDefaults('<!DOCTYPE html>\n<html>\n<head>\n<title>x</title></head></html>');
    expect(out).toContain('<meta name="color-scheme" content="light">');
    expect(out).toContain('<html lang="en">');
    expect(injectHeadDefaults(out)).toBe(out);
  });

  test('keeps an existing lang and colour-scheme', () => {
    const src = '<html lang="fr"><head><meta name="color-scheme" content="light dark"></head></html>';
    expect(injectHeadDefaults(src)).toBe(src);
  });
});

describe('content security policy', () => {
  test("is enforced and allows the site's script hosts", () => {
    expect(CSP).toContain("object-src 'none'");
    expect(CSP).toContain("base-uri 'self'");
    expect(CSP).toContain("frame-ancestors 'self'");
    expect(CSP).toContain('https://static.cloudflareinsights.com');
    expect(CSP).toContain('https://rum.aem.page');
  });
});

describe('one-hop redirects for dead links', () => {
  test('known dead addresses resolve to their final address', () => {
    expect(resolveSiteRedirect('/slides.html')).toBe('/vue-slides.html');
    expect(resolveSiteRedirect('/blogs/ddt/integrations')).toBe('/blogs/ddt/integrations/');
    expect(resolveSiteRedirect('/blogs/mx/content-operations'))
      .toBe('https://mx.allabout.network/blog/content-operations/');
  });

  test('unknown paths and inherited keys are not redirected', () => {
    expect(resolveSiteRedirect('/anything-else')).toBeNull();
    expect(resolveSiteRedirect('constructor')).toBeNull();
  });

  test('no target is itself a redirect source (no chains)', () => {
    Object.values(SITE_REDIRECTS).forEach((target) => {
      expect(resolveSiteRedirect(target)).toBeNull();
    });
  });
});
