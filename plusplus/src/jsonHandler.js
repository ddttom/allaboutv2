/**
 * @file jsonHandler.js
 * @description Source module — json handler
 * @version 1.0
 * @author Tom Cranstoun
 *
 * @mx:category mx-tools
 * @mx:status active
 * @mx:contentType script
 * @mx:tags tool
 * @mx:partOf mx-os
 */
/* eslint-disable max-len, no-restricted-syntax, no-shadow */
import {
  replaceTokens,
  convertToISODate,
  getConfigTruth,
  readVariables,
} from './variables.js';

const TOKEN_ONLY = /^\$[^$\s]+\$$/;

function slugify(text) {
  return String(text).toLowerCase().normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function replaceInValue(config, value) {
  if (typeof value === 'string') {
    const out = replaceTokens(config, value);
    // A value that is still a bare token has no data: drop it.
    return TOKEN_ONLY.test(out.trim()) ? undefined : out;
  }
  if (Array.isArray(value)) {
    return value.map((v) => replaceInValue(config, v)).filter((v) => v !== undefined);
  }
  if (value && typeof value === 'object') {
    const out = {};
    Object.entries(value).forEach(([k, v]) => {
      const r = replaceInValue(config, v);
      if (r !== undefined && r !== '') out[k] = r;
    });
    return out;
  }
  return value;
}

/**
 * Gives each Organization, WebSite and Person one stable @id derived from the
 * site origin, so every page describes the same entity under the same
 * identifier and machines can join them.
 * @param {*} node parsed JSON-LD
 * @param {string} origin site origin, for example https://allabout.network
 * @returns {*} the same structure with @id values added
 */
export function addStableIds(node, origin) {
  if (Array.isArray(node)) {
    node.forEach((n) => addStableIds(n, origin));
    return node;
  }
  if (node && typeof node === 'object') {
    const type = node['@type'];
    if (!node['@id']) {
      if (type === 'Organization') node['@id'] = `${origin}/#organization`;
      else if (type === 'WebSite') node['@id'] = `${origin}/#website`;
      else if (type === 'Person' && node.name) node['@id'] = `${origin}/#person-${slugify(node.name)}`;
    }
    Object.values(node).forEach((v) => addStableIds(v, origin));
  }
  return node;
}

/**
 * Replaces tokens leaf by leaf, adds stable ids, and returns null when nothing
 * is left to publish (so no empty JSON-LD block is added to the page).
 * @param {*} json parsed JSON-LD template
 * @param {Object} config token map (window.siteConfig)
 * @param {string} origin site origin
 * @returns {Object|null}
 */
export function finaliseJsonLd(json, config, origin) {
  const replaced = replaceInValue(config || {}, json);
  if (!replaced || typeof replaced !== 'object' || !Object.keys(replaced).length) return null;
  const graph = replaced['@graph'];
  if (Array.isArray(graph) && !graph.length) return null;
  return addStableIds(replaced, origin);
}

export function extractJsonLd(parsedJson) {
  const jsonLd = {};
  const hasDataArray = 'data' in parsedJson && Array.isArray(parsedJson.data);
  if (hasDataArray) {
    parsedJson.data.forEach((item) => {
      let key = item.Item.trim().toLowerCase();
      const reservedKeySet = new Set([
        'type',
        'context',
        'id',
        'value',
        'reverse',
        'container',
        'graph',
      ]);
      if (reservedKeySet.has(key)) {
        key = `@${key}`;
      }
      const value = item.Value.trim();
      jsonLd[key] = value;
    });
    return jsonLd;
  }
  return parsedJson;
}

function determineReferenceDate() {
  const publicationSelectors = [
    'meta[name="publication-date"]',
    'meta[property="article:published_time"]',
    'meta[name="date"]',
    'meta[property="article:published"]',
    'meta[name="dc.date"]',
    'meta[name="dc-date"]',
  ];

  for (const selector of publicationSelectors) {
    const metaTag = document.querySelector(selector);
    if (metaTag) {
      const dateValue = metaTag.getAttribute('content');
      if (dateValue) {
        const parsedDate = convertToISODate(dateValue);
        if (parsedDate !== dateValue) {
          return new Date(parsedDate);
        }
      }
    }
  }
  return null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function normalisePath(path) {
  const p = String(path || '/').split(/[?#]/)[0].replace(/\.html$/, '');
  return p.length > 1 ? p.replace(/\/+$/, '') : '/';
}

/**
 * The last-modified date query-index.json records for a page, or null.
 * lastModified is Unix seconds, as a string or a number.
 * @param {Object} index parsed query-index.json
 * @param {string} path the page path, for example /blogs/post
 * @returns {Date|null}
 */
export function lastModifiedFor(index, path) {
  const rows = index && Array.isArray(index.data) ? index.data : [];
  const want = normalisePath(path);
  const row = rows.find((r) => r && normalisePath(r.path) === want);
  const seconds = row ? Number(row.lastModified) : NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return new Date(seconds * 1000);
}

async function indexDateFor(path) {
  try {
    const resp = await fetch(`${window.location.origin}/query-index.json`);
    if (!resp.ok) return null;
    return lastModifiedFor(await resp.json(), path);
  } catch (error) {
    return null;
  }
}

/**
 * Fills the Content Ops date fields from a known reference date. With no
 * reference date nothing is invented: the date fields are left out, never set
 * to the time the page happens to be viewed.
 * @param {Object} co content ops fields already read from the page
 * @param {Date|null} referenceDate the page's publication or last-modified date
 * @param {number} reviewDays days from the reference date to review
 * @param {number} expiryDays days from the reference date to expiry
 * @returns {Object} co with the date fields filled where a date is known
 */
export function contentOpsDates(co, referenceDate, reviewDays, expiryDays) {
  const out = { ...co };
  if (!(referenceDate instanceof Date) || Number.isNaN(referenceDate.getTime())) return out;
  const at = (days) => new Date(referenceDate.getTime() + days * DAY_MS).toISOString();
  out['co:reviewdatetime'] = at(reviewDays);
  out['co:startdatetime'] ||= referenceDate.toISOString();
  out['co:publisheddatetime'] ||= referenceDate.toISOString();
  out['co:expirydatetime'] ||= at(expiryDays);
  return out;
}

export async function createJSON() {
  window.cmsplus.debug('createJSON');
  const dc = {};
  let co = {};
  const referenceDate = determineReferenceDate()
    || await indexDateFor(window.location.pathname);
  const metaTags = document.querySelectorAll('meta');
  metaTags.forEach((metaTag) => {
    let key = metaTag.getAttribute('name') || metaTag.getAttribute('property');
    let value = metaTag.getAttribute('content');
    key = key.replaceAll(' ', '');
    if (key.includes('date')) {
      value = convertToISODate(value);
    }

    if (key.startsWith('dc-')) {
      const dcKey = key.replace('dc-', 'dc:').replaceAll(' ', '');
      // For DC date fields, ensure they use the reference date context
      if (dcKey.includes('date') && !value) {
        if (referenceDate) dc[dcKey] = referenceDate.toISOString();
      } else {
        dc[dcKey] = value;
      }
    }
    if (key.startsWith('co-')) {
      co[key.replace('co-', 'co:').replaceAll(' ', '')] = value;
    }
    if (key && value) {
      let prefix = '';
      if (!key.includes(':')) {
        prefix = 'meta:';
      }
      if (key.includes('meta:og:') || key.includes('meta:twitter:')) {
        key.replace('meta:', '');
      }
      if (key === 'og:image:secure_url') {
        key = 'og:image_secure_url';
      }
      window.siteConfig[`$${prefix}${key}$`] = value;
    }
  });

  window.siteConfig['$meta:author$'] ??= window.siteConfig['$company:name$'];

  if (getConfigTruth('$meta:enableprofilevariables$')) {
    let profileConfig = window.siteConfig?.['$meta:author$'];
    if (profileConfig) {
      profileConfig = profileConfig.replaceAll(' ', '-').toLowerCase();
      await readVariables(
        `${window.location.origin}/profiles/${profileConfig}.json`,
      );
    }
  }
  if (window.siteConfig?.['$meta:command$']) {
    const commands = window.siteConfig['$meta:command$'].split(';');
    // eslint-disable-next-line no-restricted-syntax
    for (const command of commands) {
      const phrase = command.split('=');
      if (phrase.length === 2) {
        // eslint-disable-next-line prefer-destructuring, semi
        window.siteConfig[`$${phrase[0].trim().toLowerCase()}$`] = phrase[1].trim();
      }
    }
  }

  // fix up missing configs

  window.siteConfig['$meta:contentauthor$']
    ??= window.siteConfig['$meta:author$'];
  window.siteConfig['$meta:pagename$'] ??= window.siteConfig['$page:name$'];
  window.siteConfig['$meta:longdescription$']
    ??= window.siteConfig['$meta:description$'];
  if (window.siteConfig['$meta:pagename$'] === '/') {
    window.siteConfig['$meta:pagename$'] = 'home';
    window.siteConfig['$meta:category$'] ??= 'home';
  }
  window.siteConfig['$meta:category'] ??= 'none';

  const jsonLdKeys = [
    '$meta:json-ld$',
    '$meta:json+ld$',
    '$meta:ld+json$',
    '$meta:jsonld$',
  ];

  window.siteConfig = window.siteConfig || {};
  window.siteConfig['$meta:json-ld$'] = jsonLdKeys.reduce((acc, key) => acc || window.siteConfig[key], null)
    || 'owner';

  if (window.siteConfig?.['$meta:category$'] === 'home') {
    window.siteConfig['$meta:category$'] = 'none';
  }

  // decode the language
  const lang = window.siteConfig['$system:language$']
    || window.siteConfig?.['$meta:lang$']
    || window.siteConfig?.['$meta:language$']
    || window.siteConfig?.['$meta:dc-language$']
    || window.navigator.language
    || 'en';
  window.siteConfig['$system:language$'] = lang;
  document.querySelector('html').setAttribute('lang', lang);
  if (lang === 'ar') {
    document.querySelector('html').setAttribute('dir', 'rtl');
  }
  co['co:language'] = lang;
  co['co:author'] = window.siteConfig['$meta:author$'];
  window.cmsplus.helpapikey = window.siteConfig?.['$system:.helpapikey$'] ?? '';

  const dcString = JSON.stringify(dc, null, '\t');
  if (getConfigTruth('$meta:enabledublincore$')) {
    if (dcString.length > 2) {
      const script = document.createElement('script');
      script.type = 'application/ld+json';
      script.setAttribute('data-role', 'dublin core');
      // Valid JSON: replace tokens per value, then serialise.
      const dcJson = replaceInValue(window.siteConfig, JSON.parse(dcString));
      script.textContent = JSON.stringify({ '@graph': [dcJson] }, null, '\t');
      document.head.appendChild(script);
    }
  }

  // Review and expiry periods from the site configuration, in days.
  let reviewDays = parseInt(window.siteConfig['$co:defaultreviewperiod'], 10);
  if (Number.isNaN(reviewDays)) {
    reviewDays = 300;
    window.siteConfig['$co:defaultreviewperiod'] = reviewDays;
  }
  let expiryDays = parseInt(window.siteConfig['$co:defaultexpiryperiod'], 10);
  if (Number.isNaN(expiryDays)) {
    expiryDays = 365;
    window.siteConfig['$co:defaultexpiryperiod'] = expiryDays;
  }
  // Dates come from the page's publication meta or query-index.json lastModified,
  // never from the time the page is viewed.
  co = contentOpsDates(co, referenceDate, reviewDays, expiryDays);
  if (!co['co:restrictions']) {
    co['co:restrictions'] = window.siteConfig['$co:defaultrestrictions'];
  }
  if (!co['co:tags']) {
    co['co:tags'] = window.siteConfig['$co:defaulttags'];
  }

  if (getConfigTruth('$meta:enablecontentops$')) {
    const coJson = replaceInValue(window.siteConfig, JSON.parse(JSON.stringify(co)));
    if (coJson && Object.keys(coJson).length) {
      const script = document.createElement('script');
      script.type = 'application/ld+json';
      script.setAttribute('data-role', 'content ops');
      script.textContent = JSON.stringify({ '@graph': [coJson] }, null, '\t');
      document.head.appendChild(script);
    }
  }
  window.cmsplus.debug('complete create json');
}

export async function handleMetadataJsonLd() {
  window.cmsplus.debug('handleMetadataJsonLd');
  // assume we have an url, if not we have a role -  construct url on the fly
  let content = window.siteConfig['$meta:json-ld$'];
  try {
    // Attempt to parse the content as a URL
    // eslint-disable-next-line no-new
    new URL(content);
  } catch (error) {
    // Content is not a URL, construct the JSON-LD URL based on content and current domain
    content = `${window.location.origin}/config/json-ld/${content}.json`;
  }

  try {
    const resp = await fetch(content);
    if (!resp.ok) {
      throw new Error(`Failed to fetch JSON-LD content: ${resp.status}`);
    }
    let json = await resp.json();
    json = extractJsonLd(json);
    // Replace tokens on each string value, never on the serialised text, so a
    // value holding a quote or backslash cannot break the JSON.
    json = finaliseJsonLd(json, window.siteConfig, window.location.origin);
    if (!json) {
      window.cmsplus.debug('no JSON-LD content, block not added');
      return;
    }
    const jsonString = JSON.stringify(json, null, '\t');
    // Create and append a new script element with the processed JSON-LD data
    const script = document.createElement('script');
    script.type = 'application/ld+json';
    script.setAttribute('data-role', content.split('/').pop().split('.')[0]); // Set role based on the final URL
    script.setAttribute('id', 'ldMeta');
    script.textContent = jsonString;
    document.head.appendChild(script);
    document
      .querySelectorAll('meta[name="longdescription"]')
      .forEach((section) => section.remove());
  } catch (error) {
    // no schema.org for your content, just use the content as is
    // eslint-disable-next-line no-console
    console.log('Error processing ld+json metadata:', error);
  }
  window.cmsplus.debug('complete handleMetadataJsonLd');
}
