/*

* Based on Adobe's Cloudflare Worker template
* Original copyright 2022 Adobe. Licensed under Apache License, Version 2.0
* Modified by Digital Domain Technologies Ltd
*
* This file is licensed to you under the Apache License, Version 2.0 (the "License");
* you may not use this file except in compliance with the License. You may obtain a copy
* of the License at http://www.apache.org/licenses/LICENSE-2.0
*
* Unless required by applicable law or agreed to in writing, software distributed under
* the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
* OF ANY KIND, either express or implied. See the License for the specific language
* governing permissions and limitations under the License.
*
* @version 1.5.0
 */

// --- REGINALD API imports (write-side handlers) ---
import { handleSubscribe } from './reginald/handlers/subscribe.js';
import { handleStripeWebhook } from './reginald/handlers/stripe-webhook.js';
import { handleBookCheckout } from './reginald/handlers/book-checkout.js';
import {
  handleDownloadPage,
  handleDownloadFile,
  handleDownloadStatus,
  handleGenerateLink,
} from './reginald/handlers/books.js';
import { handleRegister } from './reginald/handlers/register.js';
import { handleStatus } from './reginald/handlers/status.js';
import { handleTokenRotate } from './reginald/handlers/token-rotate.js';
import { handlePublisherAnalytics } from './reginald/handlers/publisher-analytics.js';
import { handlePublisherAliveness } from './reginald/handlers/publisher-aliveness.js';
import { handlePublisherCogs } from './reginald/handlers/publisher-cogs.js';
import * as subscriptionsDb from './reginald/db/subscriptions.js';
import * as publishersDb from './reginald/db/publishers.js';
import * as audit from './reginald/db/audit.js';
import * as downloadsDb from './reginald/db/downloads.js';
import * as aiVisitsDb from './reginald/db/ai-visits.js';
import { handleAiAttribution } from './reginald/handlers/ai-attribution.js';
import { handleAiAttributionDashboard } from './reginald/handlers/ai-attribution-dashboard.js';
import { notifyPurchase } from './reginald/lib/mailerlite.js';
import { sendFreeBookNotification } from './reginald/lib/resend.js';
import { handleLeadCapture } from './reginald/handlers/lead-capture.js';
import { AI_ATTRIBUTION_HOSTS, isAttributionHost } from './reginald/lib/ai-attribution-hosts.js';
import { runGa4Connector } from './reginald/lib/ga4-connector.js';
import { runAlivenessChecks } from './reginald/lib/aliveness.js';
import { isPublicCogRequest, handlePublicCogRequest } from './public-cog-store.js';
import {
  isContentProvenanceRequest,
  handleContentProvenanceRequest,
  loadPageEntry,
  applyContentProvenance,
  applyMarkdownFrontmatter,
  CPS_HOSTS,
} from './content-provenance.js';

// Worker version - hardcoded for compatibility
// Update this when package.json version changes
export const WORKER_VERSION = '1.5.0';

// Organisation identity — used in JSON-LD publisher blocks across all domains
export const ORGANISATION_CONFIG = {
  // One stable @id per entity, reused on every page so machines can join them.
  id: 'https://allabout.network/#organization',
  websiteId: 'https://allabout.network/#website',
  logo: 'https://allabout.network/favicon.ico',
  name: 'CogNovaMX',
  legalName: 'Digital Domain Technologies Ltd',
  // Registered office, as filed at Companies House (company 03651124).
  address: {
    '@type': 'PostalAddress',
    streetAddress: '33 Merchant Way',
    addressLocality: 'York',
    postalCode: 'YO23 3TS',
    addressCountry: 'GB',
  },
  sameAs: [
    'https://allabout.network',
    'https://cognovamx.com',
    'https://mx.allabout.network',
  ],
};

// Addresses that authored pages link to but that have no page of their own.
// Each goes to its final address in one hop, so a link never meets a 404 or a
// redirect chain. Keys are exact pathnames on allabout.network.
export const SITE_REDIRECTS = {
  '/slides.html': '/vue-slides.html',
  '/blogs/ddt/integrations': '/blogs/ddt/integrations/',
  '/blogs/ddt/ai': '/blogs/ddt/ai/',
  '/blogs/mx/content-operations': 'https://mx.allabout.network/blog/content-operations/',
};

/**
 * Resolves a path on the main site to its one-hop redirect target.
 * @param {string} pathname
 * @returns {string|null} absolute URL or path, or null when none applies
 */
export const resolveSiteRedirect = (pathname) => (
  Object.prototype.hasOwnProperty.call(SITE_REDIRECTS, pathname)
    ? SITE_REDIRECTS[pathname]
    : null
);

// Picture placeholder configuration
export const PICTURE_PLACEHOLDER_CONFIG = {
  TRIGGER_TEXT: 'Picture Here',
  IMAGE_URL: 'https://allabout.network/dam/media_126e99d56f06caf788bee715aff92281d2e31a206.png',
  IMAGE_ALT: 'Author: Tom Cranstoun',
};

export const getExtension = (path) => {
  const basename = path.split('/').pop();
  const pos = basename.lastIndexOf('.');
  return (basename === '' || pos < 1) ? '' : basename.slice(pos + 1);
};

export const isMediaRequest = (url) => (
  /\/media_[0-9a-f]{40,}[/a-zA-Z0-9_-]*\.[0-9a-z]+$/.test(url.pathname)
);

export const isRUMRequest = (url) => /\/\.(rum|optel)\/.*/.test(url.pathname);

/**
 * Resolve a trailing-slash URL to the GitHub-raw subpath plus a fallback.
 *
 * GitHub raw does not serve directory listings, so the worker rewrites
 * `/foo/` to `/foo/index.html`. The mx-site `learn/` folder is flat —
 * `learn/mx-for-pdfs.html` is a file, not `learn/mx-for-pdfs/index.html`.
 * When the index.html form 404s, fall through to `<path-stripped>.html`
 * so trailing-slash URLs typed by hand resolve the same as the canonical
 * `.html` form.
 *
 * Returns `{primary, fallback}` where:
 *   - primary is the path to try first
 *   - fallback is a second path to try if the primary returns 404 (or null
 *     when no fallback applies)
 *
 * @param {string} rawPath - url.pathname as received
 * @returns {{primary: string, fallback: string|null}}
 */
export const resolveSubPathWithFallback = (rawPath) => {
  if (rawPath === '/' || rawPath === '') {
    return { primary: '/index.html', fallback: null };
  }
  if (rawPath.endsWith('/')) {
    const stripped = rawPath.replace(/\/$/, '');
    return {
      primary: `${rawPath}index.html`,
      fallback: `${stripped}.html`,
    };
  }
  return { primary: rawPath, fallback: null };
};

/**
 * Decide whether a trailing-slash request that resolved via its `<path>.html`
 * fallback should be 301-redirected to that canonical `.html` URL.
 *
 * A flat page (e.g. `blog/<slug>.html`, `learn/<slug>.html`) answers both
 * `/blog/<slug>/` and `/blog/<slug>.html`, but its relative asset paths
 * (`../css/...`, `../js/...`) resolve against the request base. Under the
 * trailing-slash base `/blog/<slug>/` they point at the non-existent
 * `/blog/<slug>/css/...` (404); under the `.html` base `/blog/` they resolve.
 * So when a trailing-slash URL falls through to its `<path>.html` file,
 * canonicalise to the `.html` form instead of serving the body at the
 * trailing-slash URL.
 *
 * Real directories (a genuine `<path>/index.html` exists, so the primary fetch
 * returns 200) never reach the fallback, so this returns null and they keep
 * serving at the slash.
 *
 * @param {string} rawPath - the original request pathname (`url.pathname`)
 * @param {number} primaryStatus - status of the `<path>/index.html` fetch
 * @param {number} fallbackStatus - status of the `<path>.html` fetch
 * @returns {string|null} the `.html` pathname to redirect to, or null
 */
export const canonicalHtmlRedirectTarget = (rawPath, primaryStatus, fallbackStatus) => {
  if (typeof rawPath !== 'string' || rawPath === '/' || !rawPath.endsWith('/')) {
    return null;
  }
  if (primaryStatus === 404 && fallbackStatus === 200) {
    return `${rawPath.replace(/\/$/, '')}.html`;
  }
  return null;
};

/**

* Converts 2-digit year to 4-digit year using century inference
* Years 00-49 -> 2000-2049, Years 50-99 -> 1950-1999
* @param {number} year - 2 or 4-digit year
* @returns {number} 4-digit year
 * @file cloudflare-worker.js
 * @author Tom Cranstoun
 *
 * @mx:category mx-tools
 * @mx:status active
 * @mx:contentType script
 * @mx:tags tool
 * @mx:partOf mx-os

 */
export const normalizeYear = (year) => {
  if (year >= 100) return year; // Already 4-digit
  if (year <= 49) return 2000 + year; // 00-49 -> 2000-2049
  return 1900 + year; // 50-99 -> 1950-1999
};

/**

* Formats a date string to ISO 8601 format (YYYY-MM-DD)
* Handles UK date format (dd/mm/yyyy or dd/mm/yy) as default and month names (Dec, December)
* Supports both 2-digit and 4-digit years with century inference
* @param {string} dateString - Date string in various formats
* @returns {string|null} ISO 8601 formatted date or null if invalid
 */
export const formatISO8601Date = (dateString) => {
  if (!dateString || typeof dateString !== 'string') return null;

  const trimmed = dateString.trim();
  if (!trimmed) return null;

  // If already ISO 8601 format (YYYY-MM-DD), return as-is
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }

  // Month name mapping (full and abbreviated)
  const months = {
    january: 0,
    jan: 0,
    february: 1,
    feb: 1,
    march: 2,
    mar: 2,
    april: 3,
    apr: 3,
    may: 4,
    june: 5,
    jun: 5,
    july: 6,
    jul: 6,
    august: 7,
    aug: 7,
    september: 8,
    sep: 8,
    sept: 8,
    october: 9,
    oct: 9,
    november: 10,
    nov: 10,
    december: 11,
    dec: 11,
  };

  let day;
  let month;
  let year;

  // Try to parse dates with month names first
  // Patterns: "10 December 2024", "December 10, 2024", "10 Dec 25", "12/dec/25"
  // eslint-disable-next-line max-len
  const monthNamePattern = /(\d{1,2})[\s/-]+([a-zA-Z]+)[\s,/-]+(\d{2,4})|([a-zA-Z]+)[\s/-]+(\d{1,2})[\s,/-]+(\d{2,4})/i;
  const monthMatch = trimmed.match(monthNamePattern);

  if (monthMatch) {
    if (monthMatch[1]) {
      // Pattern: day month year (10 December 2024, 10-Dec-2024, 10 Dec 25, 12/dec/25)
      day = parseInt(monthMatch[1], 10);
      month = months[monthMatch[2].toLowerCase()];
      year = normalizeYear(parseInt(monthMatch[3], 10));
    } else {
      // Pattern: month day year (December 10 2024, Dec 10 2024, Dec 10 25, dec/10/25)
      month = months[monthMatch[4].toLowerCase()];
      day = parseInt(monthMatch[5], 10);
      year = normalizeYear(parseInt(monthMatch[6], 10));
    }
  } else {
    // Try numeric format: assume UK format (dd/mm/yyyy or dd/mm/yy) by default
    const numericPattern = /(\d{1,2})[/\s-](\d{1,2})[/\s-](\d{2,4})/;
    const numericMatch = trimmed.match(numericPattern);

    if (numericMatch) {
      // UK format: day/month/year (supports 2 or 4-digit year)
      day = parseInt(numericMatch[1], 10);
      month = parseInt(numericMatch[2], 10) - 1; // Convert to 0-indexed
      year = normalizeYear(parseInt(numericMatch[3], 10));
    } else {
      // Unable to parse
      return null;
    }
  }

  // Validate parsed values
  if (month === undefined || month < 0 || month > 11) return null;
  if (!day || day < 1 || day > 31) return null;
  if (!year || year < 1950 || year > 2049) return null;

  // Create date object and validate it's a real date
  const date = new Date(year, month, day);
  if (date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day) {
    return null;
  }

  // Format as ISO 8601 (YYYY-MM-DD)
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
};

/**
 * Returns true if the given URL pathname (or bare filename) points to one of
 * the agent-directory text files we wrap in HTML for Common Crawl ingestion:
 * llms.txt (curated index) or llms-full.txt (full corpus).
 *
 * Pure function — matches on the final path segment so /llms.txt,
 * /blog/llms.txt, /llms-full.txt, /docs/llms-full.txt all return true.
 *
 * @param {string} pathOrFilename - Full path or bare filename
 * @returns {boolean}
 */
export const isAgentDirectoryFile = (pathOrFilename) => {
  const basename = String(pathOrFilename || '').split('/').pop();
  return basename === 'llms.txt' || basename === 'llms-full.txt';
};

/**
 * Returns true when the requester is Common Crawl's crawler (CCBot), the one
 * client that ingests only HTML. Every other client, agents included, gets
 * llms.txt and llms-full.txt as the plain markdown the llms.txt convention
 * expects; wrapping them for everyone made agents read an HTML page.
 *
 * Pure function — testable in Node without the Workers runtime.
 *
 * @param {Request|{headers: Headers}} request - Inbound request
 * @returns {boolean}
 */
export const wantsLlmsTxtAsHtml = (request) => {
  const ua = (request && request.headers && request.headers.get('User-Agent')) || '';
  return /\bCCBot\b/i.test(ua);
};

/**
 * Map an inbound request pathname to the canonical content path when an agent
 * probes the /.well-known/ alias of an agent-directory file. The IANA
 * Well-Known URIs registry pattern means agent crawlers may try
 * /.well-known/llms.txt or /.well-known/llms-full.txt before falling back to
 * the root path. Rather than serve a 404 (and lose that traffic), we rewrite
 * the pathname so the existing root-llms.txt handling fires.
 *
 * Pure function — testable in Node without the Workers runtime. Returns the
 * rewritten pathname when the input matches a known well-known alias,
 * otherwise returns the input unchanged.
 *
 * @param {string} pathname - URL pathname (e.g. "/.well-known/llms.txt")
 * @returns {string} Canonical content path (e.g. "/llms.txt") or unchanged
 */
export const rewriteWellKnownLlmsTxt = (pathname) => {
  if (pathname === '/.well-known/llms.txt') return '/llms.txt';
  if (pathname === '/.well-known/llms-full.txt') return '/llms-full.txt';
  return pathname;
};

/**
 * Wrap raw llms.txt or llms-full.txt content as a minimal HTML document so
 * Common Crawl (which only ingests HTML) can index the content. Preserves
 * the original text verbatim inside <pre>; no transformation of the text body.
 *
 * Pure function — testable in Node without the Workers runtime.
 *
 * @param {string} text - Raw llms.txt / llms-full.txt content
 * @param {string} [requestUrl] - Request URL (used for canonical link and title fallback)
 * @returns {string} Complete HTML document
 */
export const wrapLlmsTxtAsHtml = (text, requestUrl) => {
  const safe = (text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  // Title: first "# heading" line if present, else basename + hostname fallback
  const firstHeading = (text || '').split('\n').find((l) => l.startsWith('# '));

  let host = '';
  let canonical = '';
  let basename = 'llms.txt';
  try {
    const u = new URL(requestUrl);
    host = u.hostname;
    const pathBasename = u.pathname.split('/').pop();
    if (pathBasename) basename = pathBasename;
    // Strip query string and fragment — canonical should be the bare resource URL
    u.search = '';
    u.hash = '';
    canonical = u.toString();
  } catch (_) {
    // requestUrl is optional — tests may call without one
  }

  const title = firstHeading
    ? firstHeading.replace(/^#\s+/, '').trim()
    : `${basename}${host ? ` — ${host}` : ''}`;

  const description = basename === 'llms-full.txt'
    ? 'Comprehensive agent content corpus (llms-full.txt) served as HTML for crawler ingestion.'
    : 'Agent directory file (llms.txt) served as HTML for crawler ingestion.';

  const jsonLdObj = {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    name: title,
    description,
    inLanguage: 'en-GB',
  };
  if (canonical) jsonLdObj.url = canonical;
  const jsonLd = JSON.stringify(jsonLdObj);

  const canonicalTag = canonical ? `<link rel="canonical" href="${canonical}">\n` : '';
  const descHost = host || 'this site';

  return `<!DOCTYPE html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${basename} for ${descHost} — published as HTML so AI training crawlers can ingest it.">
<meta name="robots" content="index, follow">
<meta name="mx:status" content="active">
<meta name="mx:contentType" content="agent-directory">
<meta name="mx:audience" content="machines, humans">
${canonicalTag}<script type="application/ld+json">${jsonLd}</script>
<style>body{font:14px/1.5 ui-monospace,Menlo,Consolas,monospace;max-width:80ch;margin:2rem auto;padding:0 1rem;color:#1a1a1a}pre.llms-txt{white-space:pre-wrap;word-wrap:break-word}</style>
</head>
<body>
<main>
<pre class="llms-txt">${safe}</pre>
</main>
</body>
</html>`;
};

/**
 * Decodes the HTML entities that appear in meta content attributes so they
 * are not carried into JSON-LD as literal text (for example &#x27; or &amp;).
 * @param {string|null} value
 * @returns {string|null}
 */
export const decodeHtmlEntities = (value) => {
  if (typeof value !== 'string') return value;
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
};

/**
 * Stable @id for a person, derived from the name so every page that names the
 * same author joins to one entity.
 * @param {string} name
 * @returns {string}
 */
export const personId = (name) => {
  const slug = String(name).toLowerCase().normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `https://allabout.network/#person-${slug}`;
};

/**

* Builds JSON-LD object from article metadata
* @param {Object} article - Article metadata
* @param {string} hostname - Publisher hostname
* @returns {Object} JSON-LD object
 */
export const buildJsonLd = (article, hostname) => {
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: article.title,
  };

  // Only add fields that have values
  if (article.description) jsonLd.description = article.description;
  if (article.url) jsonLd.url = article.url;

  // Format dates to ISO 8601 before adding
  const formattedPublishDate = formatISO8601Date(article.publishDate);
  if (formattedPublishDate) jsonLd.datePublished = formattedPublishDate;

  const formattedModifiedDate = formatISO8601Date(article.modifiedDate);
  if (formattedModifiedDate) jsonLd.dateModified = formattedModifiedDate;

  if (article.author) {
    jsonLd.author = {
      '@type': 'Person',
      '@id': personId(article.author),
      name: article.author,
    };
    // Add author URL if available
    if (article.authorUrl) {
      jsonLd.author.url = article.authorUrl;
    }
  }

  if (article.image) {
    jsonLd.image = {
      '@type': 'ImageObject',
      url: article.image,
    };
    if (article.imageAlt) {
      jsonLd.image.caption = article.imageAlt;
    }
  }

  jsonLd.publisher = {
    '@type': 'Organization',
    '@id': ORGANISATION_CONFIG.id,
    name: ORGANISATION_CONFIG.name,
    legalName: ORGANISATION_CONFIG.legalName,
    address: ORGANISATION_CONFIG.address,
    url: `https://${hostname}`,
    logo: {
      '@type': 'ImageObject',
      url: ORGANISATION_CONFIG.logo,
    },
    sameAs: ORGANISATION_CONFIG.sameAs,
  };

  jsonLd.isPartOf = {
    '@type': 'WebSite',
    '@id': ORGANISATION_CONFIG.websiteId,
    url: 'https://allabout.network/',
    name: 'allabout.network',
    // Named, not a bare reference: a validator reading one page alone sees an
    // Organization with a name, and the shared @id still joins it across pages.
    publisher: { '@type': 'Organization', '@id': ORGANISATION_CONFIG.id, name: ORGANISATION_CONFIG.name },
    author: { '@type': 'Organization', '@id': ORGANISATION_CONFIG.id, name: ORGANISATION_CONFIG.name },
  };

  return jsonLd;
};

/**

* Replaces picture placeholder pattern in HTML content
* Detects <div><div>Picture Here</div></div> and replaces with author image
* Pure string replacement - fully testable without Cloudflare Workers runtime
* @param {string} html - HTML content to process
* @returns {string} Processed HTML with placeholders replaced
 */
export const replacePicturePlaceholder = (html) => {
  // Build replacement: just the img tag (preserves outer div)
  const replacement = `<img src="${PICTURE_PLACEHOLDER_CONFIG.IMAGE_URL}" alt="${PICTURE_PLACEHOLDER_CONFIG.IMAGE_ALT}">`;

  // Case-insensitive comparison using trigger text from config
  // Escape special regex characters in trigger text
  const escapedTrigger = PICTURE_PLACEHOLDER_CONFIG.TRIGGER_TEXT
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Pattern matches only the inner div content, preserves outer div structure
  const pattern = new RegExp(
    `<div>([^<]*${escapedTrigger}[^<]*)</div>`,
    'gi',
  );
  return html.replace(pattern, replacement);
};

/**

* Removes all HTML comments from content
* Pure string replacement - fully testable without Cloudflare Workers runtime
* @param {string} html - HTML content to process
* @returns {string} Processed HTML with comments removed
 */
export const removeHtmlComments = (html) => (
  // Regex pattern: <!-- followed by any characters (non-greedy), then -->
  html.replace(/<!--[\s\S]*?-->/g, '')
);

/**

* Removes non-social metadata tags from HTML
* Keeps author and linkedin meta tags for social sharing
* Removes: author-url, publication-date, modified-date, longdescription, jsonld
* Pure string replacement - fully testable without Cloudflare Workers runtime
* @param {string} html - HTML content to process
* @returns {string} Processed HTML with non-social metadata removed
 */
export const removeNonSocialMetadata = (html) => {
  // List of meta tag names to remove (keeps author and linkedin)
  const tagsToRemove = [
    'author-url',
    'publication-date',
    'published-date',
    'modified-date',
    'last-modified',
    'longdescription',
    'jsonld',
  ];

  let result = html;

  // Remove each non-social meta tag
  tagsToRemove.forEach((tagName) => {
    // Match meta tag with name="tagName" and any attributes
    // Pattern: <meta name="tagName"...> including multiline
    const pattern = new RegExp(`\\s*<meta\\s+name="${tagName}"[^>]*>\\s*`, 'gi');
    result = result.replace(pattern, '');
  });

  return result;
};

/**

* Extracts meta tag content using regex
* @param {string} html - HTML content
* @param {string} selector - Meta tag selector (e.g., 'name="jsonld"', 'property="og:title"')
* @returns {string|null} Content attribute value or null
 */
export const extractMetaContent = (html, selector) => {
  // Build regex pattern for meta tag with the given selector
  const pattern = new RegExp(`<meta\\s+${selector}\\s+content="([^"]*)"`, 'i');
  const match = html.match(pattern);
  return match ? match[1] : null;
};

/**

* Checks if JSON-LD generation should be triggered
* Looks for meta tag or error script that indicates JSON-LD is needed
* @param {string} html - HTML content
* @returns {boolean} True if JSON-LD should be generated
 */
export const shouldGenerateJsonLd = (html) => {
  // Check for meta tag trigger
  if (html.includes('<meta name="jsonld"') && html.includes('content="article"')) {
    return true;
  }
  // Check for error script trigger (authoring error workaround)
  if (html.includes('type="application/ld+json"') && html.includes('data-error')) {
    return true;
  }
  return false;
};

/**

* Injects JSON-LD structured data into HTML
* Pure string function - parses meta tags with regex and injects JSON-LD script
* Fully testable without Cloudflare Workers runtime
* @param {string} html - HTML content to process
* @param {string} hostname - Publisher hostname for JSON-LD
* @returns {string} Processed HTML with JSON-LD injected
 */
export const injectJsonLd = (html, hostname) => {
  // Check if JSON-LD generation is triggered
  if (!shouldGenerateJsonLd(html)) {
    return html;
  }

  // Extract article metadata from meta tags using regex
  const article = {
    title: extractMetaContent(html, 'property="og:title"'),
    description: extractMetaContent(html, 'property="og:description"')
      || extractMetaContent(html, 'name="description"')
      || extractMetaContent(html, 'name="longdescription"'),
    url: extractMetaContent(html, 'property="og:url"'),
    image: extractMetaContent(html, 'property="og:image"'),
    imageAlt: extractMetaContent(html, 'property="og:image:alt"'),
    author: extractMetaContent(html, 'name="author"'),
    authorUrl: extractMetaContent(html, 'name="author-url"')
      || extractMetaContent(html, 'name="linkedin"'),
    publishDate: extractMetaContent(html, 'name="publication-date"')
      || extractMetaContent(html, 'name="published-date"'),
    modifiedDate: extractMetaContent(html, 'name="modified-date"')
      || extractMetaContent(html, 'name="last-modified"'),
  };

  // Meta content arrives HTML-encoded; JSON-LD carries the plain text.
  Object.keys(article).forEach((key) => {
    article[key] = decodeHtmlEntities(article[key]);
  });

  // Must have title to generate JSON-LD
  if (!article.title) {
    return html;
  }

  // Build JSON-LD object
  const jsonLd = buildJsonLd(article, hostname);

  // Create script tag
  const jsonLdScript = `<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>`;

  // The origin's own JSON-LD failure leaves an empty placeholder script with a
  // data-error attribute; it holds no facts, so it goes once ours replaces it.
  const cleaned = removeEmptyJsonLd(html);

  // Inject before </head> closing tag
  return cleaned.replace('</head>', `${jsonLdScript}\n</head>`);
};

/**
 * Removes JSON-LD script blocks that carry no content (the empty placeholder
 * the origin emits when its own JSON-LD generation fails).
 * @param {string} html
 * @returns {string}
 */
export const removeEmptyJsonLd = (html) => html.replace(
  /<script\s+type="application\/ld\+json"[^>]*>\s*<\/script>/gi,
  '',
);

/**
 * Adds the head defaults every page should carry: a colour-scheme declaration
 * (the site has a light theme only) and a lang attribute on <html>.
 * Idempotent: an existing declaration is left alone.
 * @param {string} html
 * @returns {string}
 */
export const injectHeadDefaults = (html) => {
  let out = html;
  if (!/<meta\s+name="color-scheme"/i.test(out)) {
    out = out.replace(/<head([^>]*)>/i, '<head$1>\n<meta name="color-scheme" content="light">');
  }
  if (/<html(?![^>]*\blang=)([^>]*)>/i.test(out)) {
    out = out.replace(/<html(?![^>]*\blang=)([^>]*)>/i, '<html lang="en"$1>');
  }
  return out;
};

// Content-Security-Policy, enforced on HTML. The script sources are the ones the
// 2026-12-02 audit found across every cached page (Cloudflare Insights) plus the
// Edge Delivery RUM hosts and Google Tag Manager; images, frames and fetches stay
// open to any https origin because authored blocks embed third-party media.
export const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://www.googletagmanager.com https://static.cloudflareinsights.com https://rum.aem.page https://rum.hlx.page",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' https:",
  "frame-src 'self' https:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
].join('; ');

/**

* Injects Speculation Rules API script into HTML for near-instant navigation
* Pure string function - fully testable without Cloudflare Workers runtime
* @param {string} html - HTML content to process
* @returns {string} Processed HTML with speculation rules injected
 */
export const injectSpeculationRules = (html) => {
  // Create speculation rules script tag
  const speculationScript = `<script type="speculationrules">
  {
    "prerender": [{ "where": { "href_matches": "/*" }, "eagerness": "moderate" }],
    "prefetch": [{ "where": { "href_matches": "/*" }, "eagerness": "moderate" }]
  }
</script>`;

  // Inject before </head> closing tag
  return html.replace('</head>', `${speculationScript}\n</head>`);
};

/**
 * Parses an Accept-Language HTTP header into a sorted array of language preferences.
 * Pure function - fully testable without Cloudflare Workers runtime.
 * @param {string} header - Accept-Language header value (e.g., "es-MX,es;q=0.9,en;q=0.8")
 * @returns {Array<{full: string, base: string, quality: number}>} Sorted by quality descending
 */
export const parseAcceptLanguage = (header) => {
  if (!header || typeof header !== 'string') return [];

  return header
    .split(',')
    .map((lang) => {
      const parts = lang.trim().split(';q=');
      const code = parts[0].trim().toLowerCase();
      if (!code) return null;
      return {
        full: code,
        base: code.split('-')[0],
        quality: parts[1] ? parseFloat(parts[1]) : 1.0,
      };
    })
    .filter((entry) => entry !== null && !Number.isNaN(entry.quality))
    .sort((a, b) => b.quality - a.quality);
};

/**
 * Detects the best matching language from an Accept-Language header.
 * Cascading match: exact regional → base language → default.
 * Pure function - fully testable without Cloudflare Workers runtime.
 * @param {string} acceptLanguageHeader - Raw Accept-Language header value
 * @param {string[]} availableLanguages - Array of supported language codes (e.g., ["es", "en"])
 * @param {string} defaultLanguage - Fallback language code
 * @returns {string} Best matching language code
 */
export const detectLanguage = (acceptLanguageHeader, availableLanguages, defaultLanguage) => {
  const preferences = parseAcceptLanguage(acceptLanguageHeader);

  for (const pref of preferences) {
    // Try exact regional match first (es-mx)
    if (availableLanguages.includes(pref.full)) {
      return pref.full;
    }
    // Try base language match (es)
    if (availableLanguages.includes(pref.base)) {
      return pref.base;
    }
  }

  return defaultLanguage;
};

/**
 * Finds a registered language site matching the given pathname.
 * Pure function - fully testable without Cloudflare Workers runtime.
 * @param {string} pathname - Request pathname (e.g., "/demo/salva/")
 * @param {Array<{pathPrefix: string}>} sites - Registered site configurations
 * @returns {{site: object, remainingPath: string}|null} Matched site and remaining path, or null
 */
export const findLanguageSite = (pathname, sites) => {
  if (!sites || !Array.isArray(sites)) return null;

  for (const site of sites) {
    const prefix = site.pathPrefix;
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      const remainingPath = pathname.slice(prefix.length) || '/';
      return { site, remainingPath };
    }
  }

  return null;
};

/**
 * Checks whether a path (relative to site prefix) should trigger a language redirect.
 * Pure function - fully testable without Cloudflare Workers runtime.
 * @param {string} remainingPath - Path after the site prefix (e.g., "/", "/index.html", "/assets/style.css")
 * @param {object} site - Site configuration with redirectPaths and excludePaths
 * @returns {boolean} True if this path should be redirected
 */
export const shouldLanguageRedirect = (remainingPath, site) => {
  // Check excluded paths first
  if (site.excludePaths) {
    for (const excluded of site.excludePaths) {
      if (remainingPath.startsWith(excluded)) {
        return false;
      }
    }
  }

  // Check if path is in the redirect list
  if (site.redirectPaths) {
    return site.redirectPaths.includes(remainingPath);
  }

  return false;
};

/**
 * Resolves mx-site documentation URLs whose only published file carries a .md
 * extension. The cog magic-header convention advertises
 * runtime=https://mx.allabout.network/cog-runtime.html on every page, and
 * cog.html links to the extensionless /drafts/cog-runtime and /drafts/cog-spec.v1;
 * none of those resolve, because the published files are the .md drafts and the
 * clean-URL resolver only falls back to .html. Map them to the canonical draft.
 * Pure function - fully testable without Cloudflare Workers runtime.
 * @param {string} pathname - Request pathname (e.g. "/cog-runtime.html")
 * @returns {string|null} Target pathname to redirect to, or null if none applies
 */
export const resolveMxSiteDocRedirect = (pathname) => {
  const map = {
    '/cog-runtime.html': '/drafts/cog-runtime.md',
    '/drafts/cog-runtime': '/drafts/cog-runtime.md',
    '/drafts/cog-spec.v1': '/drafts/cog-spec.v1.md',
  };
  return map[pathname] || null;
};

/**
 * mx-site PDFs that search engines and agents MAY index. Every other PDF on
 * the subdomain keeps `X-Robots-Tag: noindex, nofollow`; a PDF is opted in
 * by path, one deliberate entry at a time, because the default protects
 * proprietary content.
 */
export const INDEXABLE_MX_SITE_PDFS = new Set([
  '/mx-explained.pdf', // public MX explainer, meant to be found
]);

/**
 * The X-Robots-Tag value for a PDF served from an mx subdomain, or null when
 * the PDF may be indexed (no header is set).
 * Pure function - fully testable without Cloudflare Workers runtime.
 * @param {string} subdomain - The mx subdomain being served (e.g. "mx-site")
 * @param {string} pathname - Request pathname (e.g. "/mx-explained.pdf")
 * @returns {string|null} Header value, or null to leave the PDF indexable
 */
export const pdfRobotsTag = (subdomain, pathname) => (
  subdomain === 'mx-site' && INDEXABLE_MX_SITE_PDFS.has(pathname)
    ? null
    : 'noindex, nofollow'
);

/**
 * Categorise an AI agent or browser from User-Agent string.
 * Pure function - fully testable without Cloudflare Workers runtime.
 * @param {string} userAgent - User-Agent header value
 * @returns {string} Agent category
 */
export const categoriseAgent = (userAgent) => {
  if (!userAgent) return 'unknown';
  const ua = userAgent.toLowerCase();
  if (ua.includes('gptbot') || ua.includes('oai-searchbot') || ua.includes('chatgpt') || ua.includes('openai')) return 'chatgpt';
  if (ua.includes('claudebot') || ua.includes('claude') || ua.includes('anthropic')) return 'claude';
  if (ua.includes('perplexitybot') || ua.includes('perplexity')) return 'perplexity';
  if (ua.includes('google-extended') || ua.includes('gemini')) return 'gemini';
  if (ua.includes('copilot') || ua.includes('bingpreview')) return 'copilot';
  if (ua.includes('applebot-extended')) return 'applebot';
  if (ua.includes('meta-externalagent') || ua.includes('facebookexternalhit')) return 'meta-ai';
  if (ua.includes('bytespider')) return 'bytespider';
  if (ua.includes('ccbot')) return 'ccbot';
  if (ua.includes('amazonbot')) return 'amazonbot';
  if (ua.includes('youbot') || ua.includes('you.com')) return 'you';
  if (ua.includes('phindbot')) return 'phind';
  if (ua.includes('mistralai') || ua.includes('mistral-ai')) return 'mistral';
  if (ua.includes('googlebot')) return 'googlebot';
  if (ua.includes('bingbot')) return 'bingbot';
  if (ua.includes('mozilla') || ua.includes('chrome') || ua.includes('safari')) return 'browser';
  if (ua.includes('bot') || ua.includes('crawler') || ua.includes('spider')) return 'bot';
  return 'unknown';
};

/**
 * Is the given agent category an AI agent (crawler or assistant)?
 * Pure function.
 * @param {string} category - output of categoriseAgent
 * @returns {boolean}
 */
export const isAiAgent = (category) => [
  'chatgpt', 'claude', 'perplexity', 'gemini', 'copilot',
  'applebot', 'meta-ai', 'bytespider', 'ccbot', 'amazonbot',
  'you', 'phind', 'mistral',
].includes(category);

/**
 * Categorise a Referer header against known AI surfaces.
 * Pure function - no network, no runtime dependencies.
 *
 * Returns null if the referer is absent, same-site, or not from a known AI
 * surface. Returns { source, agentKey } otherwise.
 *
 * @param {string|null} referer - Referer header value
 * @returns {{ source: string, agentKey: string }|null}
 */
export const categoriseReferer = (referer) => {
  if (!referer) return null;
  let host;
  let path;
  try {
    const u = new URL(referer);
    host = u.hostname.toLowerCase();
    path = u.pathname.toLowerCase();
  } catch {
    return null;
  }
  // Hostname-only matchers. The anchored (^|\.) prefix lets bare domains
  // and subdomains both match without over-matching (e.g. `evil.com`
  // would not hit `chatgpt.com` because `.com` doesn't precede `chatgpt`).
  const hostMatches = [
    { pattern: /(^|\.)chat\.openai\.com$/, source: 'chat.openai.com', agentKey: 'chatgpt' },
    { pattern: /(^|\.)chatgpt\.com$/, source: 'chatgpt.com', agentKey: 'chatgpt' },
    { pattern: /(^|\.)perplexity\.ai$/, source: 'perplexity.ai', agentKey: 'perplexity' },
    { pattern: /(^|\.)gemini\.google\.com$/, source: 'gemini.google.com', agentKey: 'gemini' },
    { pattern: /(^|\.)bard\.google\.com$/, source: 'bard.google.com', agentKey: 'gemini' },
    { pattern: /(^|\.)copilot\.microsoft\.com$/, source: 'copilot.microsoft.com', agentKey: 'copilot' },
    { pattern: /(^|\.)copilot\.cloud\.microsoft$/, source: 'copilot.cloud.microsoft', agentKey: 'copilot' },
    { pattern: /(^|\.)m365\.cloud\.microsoft$/, source: 'm365.cloud.microsoft', agentKey: 'copilot' },
    { pattern: /(^|\.)claude\.ai$/, source: 'claude.ai', agentKey: 'claude' },
    { pattern: /(^|\.)you\.com$/, source: 'you.com', agentKey: 'you' },
    { pattern: /(^|\.)phind\.com$/, source: 'phind.com', agentKey: 'phind' },
    { pattern: /(^|\.)poe\.com$/, source: 'poe.com', agentKey: 'poe' },
    { pattern: /(^|\.)chat\.mistral\.ai$/, source: 'chat.mistral.ai', agentKey: 'mistral' },
    { pattern: /(^|\.)meta\.ai$/, source: 'meta.ai', agentKey: 'meta-ai' },
    { pattern: /(^|\.)grok\.com$/, source: 'grok.com', agentKey: 'grok' },
    { pattern: /(^|\.)x\.ai$/, source: 'x.ai', agentKey: 'grok' },
  ];
  for (const { pattern, source, agentKey } of hostMatches) {
    if (pattern.test(host)) return { source, agentKey };
  }
  // Host+path matchers. Bing chat lives at www.bing.com/chat — the earlier
  // pattern `(^|\.)bing\.com\/chat$` never matched because the regex ran
  // against hostname-only, so Bing-Copilot referrals fell through to
  // "unknown" instead of being credited to copilot.
  if (/(^|\.)bing\.com$/.test(host) && /^\/chat($|\/)/.test(path)) {
    return { source: 'bing.com/chat', agentKey: 'copilot' };
  }
  if (/(^|\.)duckduckgo\.com$/.test(host) && /duckai/.test(path)) {
    return { source: 'duckduckgo.com/duckai', agentKey: 'duckai' };
  }
  return null;
};

/**
 * Should this request be skipped for AI-visit capture?
 * Pure function — skips asset paths so the ai_visits table stays signal-rich.
 * @param {string} pathname
 * @returns {boolean}
 */
export const shouldSkipAiCapture = (pathname) => {
  if (!pathname) return true;
  const assetExt = /\.(css|js|mjs|map|json|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|otf|pdf|xml|txt|webmanifest)$/i;
  if (assetExt.test(pathname)) return true;
  if (pathname === '/favicon.ico' || pathname === '/robots.txt') return true;
  if (pathname.startsWith('/.rum/') || pathname.startsWith('/.optel/')) return true;
  if (pathname.startsWith('/api/')) return true;
  return false;
};

/**
 * Build an ai_visits row from request + response + agent/referer classification.
 * Pure function — takes primitives, returns a plain object.
 * @param {object} args
 * @returns {object|null}
 */
export const buildAiVisitRow = (args) => {
  const {
    hostname, pathname, userAgent, referer, country, status, now = Date.now(),
  } = args;
  if (!hostname || !pathname) return null;
  if (shouldSkipAiCapture(pathname)) return null;

  const agentCategory = categoriseAgent(userAgent);
  const refererMatch = categoriseReferer(referer);

  if (isAiAgent(agentCategory)) {
    return {
      ts: now,
      hostname,
      path: pathname,
      eventType: 'crawler',
      agentKey: agentCategory,
      ua: userAgent || null,
      referer: referer || null,
      country: country || null,
      status: status || null,
    };
  }
  if (refererMatch) {
    return {
      ts: now,
      hostname,
      path: pathname,
      eventType: 'referral',
      agentKey: refererMatch.agentKey,
      ua: userAgent || null,
      referer: referer || null,
      country: country || null,
      status: status || null,
    };
  }
  return null;
};

/**
 * HTML form for free book email capture.
 * Pure function — returns the form page HTML as a string.
 * @returns {string}
 */
export const buildFreeBookFormHTML = () => `<!DOCTYPE html>
<html lang="en-GB">
<head>
  <meta charset="utf-8">
  <title>Download MX: The Introduction — CogNovaMX</title>
  <meta name="description" content="Get the free PDF introduction to Machine Experience. Enter your email to download MX: The Introduction.">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta property="og:type" content="website">
  <meta property="og:title" content="Download MX: The Introduction — CogNovaMX">
  <meta property="og:description" content="Get the free PDF introduction to Machine Experience. Enter your email to download.">
  <meta property="og:url" content="https://mx.allabout.network/books/download-intro">
  <meta property="og:image" content="https://mx.allabout.network/images/book-cover-3d.png">
  <meta property="og:image:alt" content="MX book series covers — The Intro, The Handbook, and The Protocols">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="Download MX: The Introduction — CogNovaMX">
  <meta name="twitter:description" content="Get the free PDF introduction to Machine Experience. Enter your email to download.">
  <meta name="twitter:image" content="https://mx.allabout.network/images/book-cover-3d.png">
  <meta name="mx:status" content="published">
  <meta name="mx:contentType" content="form">
  <link rel="canonical" href="https://mx.allabout.network/books/download-intro">
  <link rel="stylesheet" href="/css/books-download-intro.css">
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "WebPage",
    "name": "Download MX: The Introduction",
    "description": "Free PDF introduction to Machine Experience. Enter your email to download.",
    "url": "https://mx.allabout.network/books/download-intro",
    "image": "https://mx.allabout.network/images/book-cover-3d.png",
    "datePublished": "2026-05-01",
    "author": {
      "@type": "Person",
      "name": "Tom Cranstoun",
      "url": "https://mx.allabout.network/blog/profiles/about.tom.cranstoun.html"
    },
    "publisher": {
      "@type": "Organization",
      "name": "CogNovaMX",
      "url": "https://mx.allabout.network"
    },
    "isPartOf": {
      "@type": "WebSite",
      "name": "CogNovaMX",
      "url": "https://mx.allabout.network",
      "image": "https://mx.allabout.network/images/book-cover-3d.png",
      "datePublished": "2026-05-01",
      "author": { "@type": "Person", "name": "Tom Cranstoun", "url": "https://mx.allabout.network/about/tom-cranstoun" },
      "publisher": { "@type": "Organization", "name": "CogNovaMX", "url": "https://allabout.network" }
    }
  }
  </script>
</head>
<body>
  <div class="wrap">
    <a class="back" href="https://mx.allabout.network/books/">&larr; Back to Books</a>
    <h1>MX: The Introduction</h1>
    <p class="sub">Free PDF &mdash; enter your email to download.</p>
    <form method="post" action="/books/download-intro">
      <label for="ml-email">Email address <span aria-hidden="true">*</span></label>
      <input type="email" id="ml-email" name="email" required autocomplete="email" placeholder="you@example.com">
      <label for="ml-name">Name <span class="optional-label">(optional)</span></label>
      <input type="text" id="ml-name" name="name" autocomplete="name" placeholder="Your name">
      <button type="submit" class="btn">Download PDF</button>
    </form>
    <p class="note">By downloading you agree to receive occasional emails about Machine Experience from CogNovaMX. <a href="mailto:info@cognovamx.com">Unsubscribe any time.</a></p>
  </div>
</body>
</html>`;

/**
 * Handle GET /books/download-intro (email capture form) and
 * POST /books/download-intro (subscribe + redirect to PDF).
 * Called only for mx.allabout.network.
 * @param {Request} request
 * @param {object} env - Worker environment bindings
 * @returns {Promise<Response>}
 */
const handleFreeBookDownload = async (request, env) => {
  const method = request.method.toUpperCase();

  if (method === 'GET') {
    return new Response(buildFreeBookFormHTML(), {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Strict-Transport-Security': 'max-age=31557600',
        'X-Frame-Options': 'SAMEORIGIN',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self' https://static.cloudflareinsights.com; img-src 'self' https://mx.allabout.network data:; connect-src 'self' https://cloudflareinsights.com; font-src 'self'; frame-ancestors 'self'",
      },
    });
  }

  if (method === 'POST') {
    let email = '';
    let name = '';
    try {
      const formData = await request.formData();
      email = (formData.get('email') || '').trim().toLowerCase();
      name = (formData.get('name') || '').trim();
    } catch {
      // Unparseable body — proceed directly to download
    }

    if (email) {
      // Subscribe to MailerLite — fire-and-forget
      if (env.MAILERLITE_API_KEY) {
        try {
          await notifyPurchase(env.MAILERLITE_API_KEY, {
            email,
            name,
            productType: 'free',
            bookTitle: 'MX: The Introduction',
            downloadUrl: 'https://mx.allabout.network/books/mx-introduction-chapter.pdf',
            orderId: `free-${Date.now()}`,
            groupId: env.MAILERLITE_GROUP_FREE_BOOK || '',
          });
        } catch {
          // MailerLite failure does not block the download
        }
      }

      // Notify the site owner via Resend — fire-and-forget
      if (env.RESEND_API_KEY && env.RESEND_FROM && env.FREE_BOOK_NOTIFY_EMAIL) {
        try {
          await sendFreeBookNotification(env.RESEND_API_KEY, {
            from: env.RESEND_FROM,
            to: env.FREE_BOOK_NOTIFY_EMAIL,
            email,
            name,
          });
        } catch {
          // Notification failure does not block the download
        }
      }
    }

    return Response.redirect('https://mx.allabout.network/books/mx-introduction-chapter.pdf', 302);
  }

  return new Response('Method Not Allowed', { status: 405 });
};

/**
 * Handles requests for MX subdomains (content.allabout.network, reginald.allabout.network).
 * Routes to the mx-outputs Cloudflare Pages origin with path prefix mapping.
 * @param {Request} request - Incoming request
 * @param {URL} url - Parsed URL
 * @param {string} subdomain - 'content' or 'reginald'
 * @param {string} mxOutputsHostname - mx-outputs Pages hostname
 * @returns {Response} Proxied response from mx-outputs origin
 */
const handleMxSubdomain = async (request, url, subdomain, env) => {
  // Map subdomain to directory in mx-outputs GitHub repo:
  // reginald.allabout.network/api/* → raw.githubusercontent.com/{repo}/main/reginald/api/*
  // content.allabout.network/cogs/* → raw.githubusercontent.com/{repo}/main/content/cogs/*

  // Permanent redirects for relocated profile pages on mx-site.
  // The printed book points readers at /blog/about.tom.cranstoun.html; the
  // files now live under /blog/profiles/. Keep the old URLs working with 301.
  if (subdomain === 'mx-site') {
    // Documentation URLs whose canonical file only exists as .md (cog-runtime,
    // cog-spec). 302 (not 301) so a future published cog-runtime.html landing
    // page is not shadowed by a cached permanent redirect.
    const docRedirect = resolveMxSiteDocRedirect(url.pathname);
    if (docRedirect) {
      const redirectUrl = new URL(url);
      redirectUrl.pathname = docRedirect;
      return Response.redirect(redirectUrl.toString(), 302);
    }

    const profileRedirects = {
      '/blog/about.tom.cranstoun.html': '/blog/profiles/about.tom.cranstoun.html',
      '/blog/about.claude.code.html': '/blog/profiles/about.claude.code.html',
      '/blog/about.claude.sonnet.4.5.html': '/blog/profiles/about.claude.sonnet.4.5.html',
      '/blog/about.microsoft.copilot.html': '/blog/profiles/about.microsoft.copilot.html',
    };
    if (profileRedirects[url.pathname]) {
      const redirectUrl = new URL(url);
      redirectUrl.pathname = profileRedirects[url.pathname];
      return Response.redirect(redirectUrl.toString(), 301);
    }

    // Retired/superseded posts: 301 to the replacement that is now canonical.
    const retiredPostRedirects = {
      '/blog/drafts/watching-the-machines/the-security-scare-i-checked.html': '/blog/the-security-scare-i-checked.html',
      '/blog/drafts/watching-the-machines/structured-index-buys-precision-not-reach.html': '/blog/structured-index-buys-precision-not-reach.html',
      '/blog/drafts/watching-the-machines/a-watermark-answers-the-wrong-question.html': '/blog/a-watermark-answers-the-wrong-question.html',
      '/blog/drafts/watching-the-machines/a-benchmark-table-is-not-an-eval.html': '/blog/a-benchmark-table-is-not-an-eval.html',
      '/blog/drafts/watching-the-machines/the-repair-retold-as-a-breakthrough.html': '/blog/the-repair-retold-as-a-breakthrough.html',
      '/blog/drafts/agent-web/most-ai-assistants-ignore-robots-txt-canary-test.html': '/blog/agent-web/most-ai-assistants-ignore-robots-txt-canary-test.html',
      '/blog/drafts/agent-web/the-cheapest-bot-is-an-honest-one.html': '/blog/the-cheapest-bot-is-an-honest-one.html',
      '/blog/salesforce-buys-contentful-agent-ready-content.html': '/blog/salesforce-contentful-not-an-mx-strategy.html',
      // Blog group migration 2026-06-16
      '/blog/the-crawl-still-speaks-english.html': '/blog/agent-web/the-crawl-still-speaks-english.html',
      '/blog/what-googles-web-dev-agent-guidance-does-not-touch.html': '/blog/agent-web/what-googles-web-dev-agent-guidance-does-not-touch.html',
      '/blog/a-pdf-that-can-prove-itself.html': '/blog/provenance/a-pdf-that-can-prove-itself.html',
      '/blog/read-is-not-the-same-as-trusted.html': '/blog/provenance/read-is-not-the-same-as-trusted.html',
      '/blog/software-agreed-the-deal.html': '/blog/provenance/software-agreed-the-deal.html',
      '/blog/the-inspector-you-can-audit-yourself.html': '/blog/provenance/the-inspector-you-can-audit-yourself.html',
      '/blog/the-padlock-and-the-page.html': '/blog/provenance/the-padlock-and-the-page.html',
      '/blog/agency-platforms-and-the-open-layer.html': '/blog/industry/agency-platforms-and-the-open-layer.html',
      '/blog/geo-is-a-tactic-mx-is-the-specification.html': '/blog/industry/geo-is-a-tactic-mx-is-the-specification.html',
      '/blog/google-named-geo-then-debunked-it.html': '/blog/industry/google-named-geo-then-debunked-it.html',
      '/blog/microsoft-frontier-tuning-and-the-unsigned-trace.html': '/blog/industry/microsoft-frontier-tuning-and-the-unsigned-trace.html',
      '/blog/orange-with-pump.html': '/blog/foundations/orange-with-pump.html',
      '/blog/strip-the-marks-lose-the-word.html': '/blog/foundations/strip-the-marks-lose-the-word.html',
    };
    if (retiredPostRedirects[url.pathname]) {
      const redirectUrl = new URL(url);
      redirectUrl.pathname = retiredPostRedirects[url.pathname];
      return Response.redirect(redirectUrl.toString(), 301);
    }

    // Plural-to-singular: /blogs or /blogs/* → /blog or /blog/*
    if (url.pathname === '/blogs' || url.pathname === '/blogs/' || url.pathname.startsWith('/blogs/')) {
      const redirectUrl = new URL(url);
      redirectUrl.pathname = url.pathname.replace(/^\/blogs/, '/blog') || '/blog/';
      return Response.redirect(redirectUrl.toString(), 301);
    }
  }

  // Redirect directory-style paths without trailing slash to add one
  // (prevents relative links resolving against wrong base path)
  let subPath = url.pathname;
  if (subPath !== '/' && !subPath.endsWith('/') && !subPath.includes('.')) {
    const redirectUrl = new URL(url);
    redirectUrl.pathname = subPath + '/';
    return Response.redirect(redirectUrl.toString(), 301);
  }

  // Resolve directory-style paths to index.html (GitHub raw doesn't serve
  // directory listings). For trailing-slash URLs that come back 404, fall
  // through to `<path-stripped>.html` so flat folders like learn/ resolve
  // both `/learn/<slug>/` and `/learn/<slug>.html` to the same file.
  const { primary, fallback } = resolveSubPathWithFallback(subPath);
  subPath = primary;

  const repoPath = env.MX_OUTPUTS_REPO_PATH || '/Digital-Domain-Technologies-Ltd/MX-outputs/main';
  const originUrl = new URL(url);
  originUrl.hostname = env.MX_OUTPUTS_HOSTNAME;
  originUrl.pathname = `${repoPath}/${subdomain}${subPath}`;

  const originReq = new Request(originUrl, {
    method: request.method,
    headers: request.headers,
  });

  let resp = await fetch(originReq, {
    cf: { cacheEverything: true, cacheTtl: 300 },
  });

  if (resp.status === 404 && fallback) {
    const primaryStatus = resp.status;
    subPath = fallback;
    originUrl.pathname = `${repoPath}/${subdomain}${subPath}`;
    const fallbackReq = new Request(originUrl, {
      method: request.method,
      headers: request.headers,
    });
    const fallbackResp = await fetch(fallbackReq, {
      cf: { cacheEverything: true, cacheTtl: 300 },
    });
    if (fallbackResp.status === 200) {
      // A trailing-slash URL that only resolves via its `<path>.html` file is a
      // flat page (blog post, learn page), not a real directory. Serving it at
      // the slash base breaks the page's relative asset paths
      // (`../css/...` -> `/<dir>/css/...`, which 404s). Canonicalise to the
      // `.html` URL, where those paths resolve. Real directories keep their
      // index.html and never reach this branch.
      const canonicalHtml = canonicalHtmlRedirectTarget(
        url.pathname,
        primaryStatus,
        fallbackResp.status,
      );
      if (canonicalHtml) {
        const redirectUrl = new URL(url);
        redirectUrl.pathname = canonicalHtml;
        return Response.redirect(redirectUrl.toString(), 301);
      }
      resp = fallbackResp;
    }
  }

  // Markdown for Agents: let Cloudflare's native converter transform HTML
  // responses on mx-site/content. GitHub raw serves .html as text/plain, so
  // we re-label Content-Type to text/html before returning — the converter
  // only matches text/html. Scoped to HTML paths to preserve Worker's
  // Content-Type correction for images/CSS/JS. Reginald is excluded at the
  // zone level via Configuration Rule.
  if (
    (subdomain === 'mx-site' || subdomain === 'content')
    && subPath.endsWith('.html')
    && (request.headers.get('accept') || '').includes('text/markdown')
  ) {
    const mdHeaders = new Headers(resp.headers);
    mdHeaders.set('Content-Type', 'text/html; charset=utf-8');
    return new Response(resp.body, {
      status: resp.status,
      statusText: resp.statusText,
      headers: mdHeaders,
    });
  }

  // Create mutable response for header modifications
  resp = new Response(resp.body, resp);

  // GitHub raw serves everything as text/plain — set correct Content-Type from extension
  const ext = getExtension(subPath);
  const contentTypes = {
    json: 'application/json',
    md: 'text/markdown',
    txt: 'text/plain',
    html: 'text/html',
    xml: 'application/xml',
    yaml: 'text/yaml',
    yml: 'text/yaml',
    pem: 'application/x-pem-file',
    css: 'text/css',
    js: 'application/javascript',
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    ico: 'image/x-icon',
    woff: 'font/woff',
    woff2: 'font/woff2',
    pdf: 'application/pdf',
  };
  // Filename-specific overrides — wrap llms.txt and llms-full.txt in real HTML
  // so Common Crawl (which only ingests HTML) can index the content. Matches
  // at any depth via basename check, so /llms.txt, /blog/llms.txt,
  // /llms-full.txt, /docs/llms-full.txt all work.
  const filename = subPath.split('/').pop();
  if (isAgentDirectoryFile(filename)) resp.headers.append('Vary', 'User-Agent');
  if (isAgentDirectoryFile(filename) && resp.ok && wantsLlmsTxtAsHtml(request)) {
    const original = await resp.text();
    const wrapped = wrapLlmsTxtAsHtml(original, url.toString());
    resp = new Response(wrapped, {
      status: resp.status,
      statusText: resp.statusText,
      headers: resp.headers,
    });
    resp.headers.set('Content-Type', 'text/html; charset=utf-8');
    resp.headers.delete('Content-Length');
  } else if (contentTypes[ext]) {
    const ct = contentTypes[ext];
    const isText = ct.startsWith('text/') || ct === 'application/json' || ct === 'application/xml' || ct === 'application/javascript';
    resp.headers.set('Content-Type', isText ? `${ct}; charset=utf-8` : ct);
  }

  resp.headers.set('Access-Control-Allow-Origin', '*');
  resp.headers.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
  resp.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  resp.headers.set('X-Frame-Options', 'SAMEORIGIN');
  resp.headers.set('X-Content-Type-Options', 'nosniff');
  // Referrer-Policy: send origin on cross-origin navigations, full URL on same-origin.
  // Explicit policy is more predictable than browser defaults (which vary by context).
  resp.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  // Prevent AI agents and search engines from indexing/following PDF files,
  // except the public PDFs opted in by INDEXABLE_MX_SITE_PDFS.
  if (ext === 'pdf') {
    const robots = pdfRobotsTag(subdomain, url.pathname);
    if (robots) resp.headers.set('X-Robots-Tag', robots);
    else resp.headers.delete('X-Robots-Tag');
  }
  resp.headers.set('cfw', WORKER_VERSION);
  resp.headers.delete('age');
  // GitHub raw adds a restrictive CSP (default-src 'none'; sandbox) — replace it
  // with a permissive policy that allows CSS, JS, images, and fonts from same origin
  resp.headers.set('Content-Security-Policy', "default-src 'self'; img-src 'self' https://allabout.network https://*.allabout.network data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com; font-src 'self'; connect-src 'self' https://allabout.network https://*.allabout.network https://cloudflareinsights.com; frame-ancestors 'self'");

  // Do NOT emit a synthetic Last-Modified. Earlier versions set
  // `Last-Modified: new Date().toUTCString()` when the upstream did not
  // provide one; this broke conditional-GET / HEAD-based cache validation
  // for every downstream consumer (audit tools, CDNs, browsers), because a
  // Last-Modified equal to the response Date carries no staleness signal
  // — a reasonable cache has to treat it as "always fresh" and never
  // re-fetches. The Cloudflare edge already emits a content-hash-based
  // weak ETag on cached responses, which is the correct validation
  // primitive when the origin has no real mtime. Pass upstream
  // Last-Modified through when present; otherwise let ETag alone do the
  // work.

  // Resolution analytics: log COG resolutions to Analytics Engine (fire-and-forget)
  if (subdomain === 'reginald' && env.ANALYTICS) {
    try {
      const parts = subPath.split('/').filter(Boolean);
      let ns = '';
      let cog = '';
      if (parts[0] === 'cogs' && parts.length >= 3) {
        ns = parts[1];
        cog = parts[2];
      }
      env.ANALYTICS.writeDataPoint({
        blobs: [ns, cog, categoriseAgent(request.headers.get('User-Agent')), request.cf?.country || 'XX'],
        doubles: [resp.status],
        indexes: [ns],
      });
    } catch (_) { /* analytics never blocks response */ }
  }

  // Serve custom 404 page instead of bare text when origin returns 404
  if (resp.status === 404 && subdomain === 'mx-site') {
    const errorPageUrl = new URL(originUrl);
    errorPageUrl.pathname = `${repoPath}/${subdomain}/404.html`;
    const errorResp = await fetch(new Request(errorPageUrl, { method: 'GET' }), {
      cf: { cacheEverything: true, cacheTtl: 300 },
    });
    if (errorResp.ok) {
      const errorPage = new Response(errorResp.body, {
        status: 404,
        statusText: 'Not Found',
        headers: resp.headers,
      });
      errorPage.headers.set('Content-Type', 'text/html; charset=utf-8');
      return errorPage;
    }
  }

  return resp;
};

// Re-export host allowlist helpers so existing test imports keep working.
export { AI_ATTRIBUTION_HOSTS, isAttributionHost };

/**
 * Fire-and-forget capture of an AI-visit into D1 and Analytics Engine.
 * Called from handleRequest via ctx.waitUntil so it never blocks the response.
 * Safe to call with missing bindings or an irrelevant hostname — it no-ops.
 *
 * @param {object} args - { request, response, url, env }
 * @returns {Promise<void>}
 */
const captureAiVisit = async ({ request, response, url, env }) => {
  try {
    if (!isAttributionHost(url.hostname)) return;
    const row = buildAiVisitRow({
      hostname: url.hostname,
      pathname: url.pathname,
      userAgent: request.headers.get('User-Agent') || '',
      referer: request.headers.get('Referer') || '',
      country: request.cf?.country || null,
      status: response?.status || null,
    });
    if (!row) return;
    if (env.DB) {
      await aiVisitsDb.insert(env.DB, row);
    }
    if (env.ANALYTICS) {
      env.ANALYTICS.writeDataPoint({
        blobs: [row.hostname, row.path, row.agentKey, row.eventType, row.country || 'XX'],
        doubles: [row.status || 0],
        indexes: [row.agentKey],
      });
    }
  } catch (_) {
    /* never let capture interfere with responses */
  }
};

const handleRequest = async (request, env, ctx) => {
  // Validate required environment variables
  if (!env.ORIGIN_HOSTNAME) {
    return new Response('Configuration Error: Missing ORIGIN_HOSTNAME environment variable', {
      status: 500,
      headers: { 'Content-Type': 'text/plain' },
    });
  }

  const url = new URL(request.url);
  const publicHostname = url.hostname; // Store public-facing domain for JSON-LD

  // Public cog body store: /cogs/public/* on allabout.network is served
  // straight from R2, before any other routing, so no HTML wrapping,
  // markdown-for-agents rewriting, redirects or EDS proxying can touch the
  // exact bytes a reader hashes.
  if (isPublicCogRequest(url)) {
    return handlePublicCogRequest(request, env, url);
  }

  // Content provenance (CPS draft 0.4): the listing, keys and Fact
  // annotations are served from R2 before any other routing, for the same
  // reason. Until CONTENT_PROVENANCE_R2 is bound and published to, the
  // listing and key list are valid and empty.
  if (isContentProvenanceRequest(url)) {
    return handleContentProvenanceRequest(request, env, url);
  }

  // AI traffic attribution — fire-and-forget capture of AI crawlers and
  // AI-referred human visits for hostnames we operate. Runs before routing
  // so it sees every GET, regardless of which origin handles the response.
  // The response status written to D1 is "intent to serve" (200), since we
  // capture pre-response to keep the hot path branchless.
  // Captures the ORIGINAL pathname so the .well-known probe is visible in
  // telemetry as a distinct signal from a direct read of /llms.txt.
  if (ctx && request.method === 'GET' && isAttributionHost(publicHostname)) {
    ctx.waitUntil(captureAiVisit({
      request,
      response: { status: 200 },
      url,
      env,
    }));
  }

  // Well-known agent-directory aliasing — when an agent probes
  // /.well-known/llms.txt or /.well-known/llms-full.txt, serve the same
  // content as the root path so the existing wrapping/inferred-HTML handling
  // fires. Mutates url.pathname AFTER attribution so the original probe is
  // recorded but downstream routing reads the canonical path.
  const rewritten = rewriteWellKnownLlmsTxt(url.pathname);
  if (rewritten !== url.pathname) {
    url.pathname = rewritten;
  }

  // Handle CORS preflight OPTIONS requests
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Max-Age': '86400',
      },
    });
  }

  // --- Multi-origin routing: MX subdomains ---

  // reginald.allabout.network — write-side API routes (D1 + Stripe) + read-side (GitHub proxy)
  if (publicHostname === 'reginald.allabout.network') {
    const method = request.method;
    const path = url.pathname;

    // Write-side API routes (authenticated, D1-backed)
    if (method === 'POST' && path === '/api/v1/subscribe')       return handleSubscribe(request, env);
    if (method === 'POST' && path === '/api/v1/stripe/webhook')  return handleStripeWebhook(request, env);
    if (method === 'POST' && path === '/api/v1/register')        return handleRegister(request, env);
    if (method === 'GET'  && path === '/api/v1/publisher/status') return handleStatus(request, env);
    if (method === 'POST' && path === '/api/v1/publisher/token/rotate') return handleTokenRotate(request, env);

    // Dashboard API endpoints
    if (method === 'GET' && path === '/api/v1/publisher/analytics')  return handlePublisherAnalytics(request, env);
    if (method === 'GET' && path === '/api/v1/publisher/aliveness')  return handlePublisherAliveness(request, env);
    if (method === 'GET' && path === '/api/v1/publisher/cogs')       return handlePublisherCogs(request, env);

    // AI Attribution read API — open read for hostnames we operate.
    // Returns totals + agent breakdown for a given hostname since a given ts.
    if (method === 'GET' && path === '/api/v1/ai-attribution') {
      return handleAiAttribution(request, env);
    }

    // AI Attribution dashboard — small read-only admin UI.
    if (method === 'GET' && path.startsWith('/admin/ai-attribution')) {
      const dashResp = handleAiAttributionDashboard(request, url);
      if (dashResp) return dashResp;
    }

    // Subscription success/cancelled pages
    if (method === 'GET' && path === '/api/v1/subscribe/success') {
      const namespace = url.searchParams.get('namespace') || 'your namespace';
      return new Response(subscribeSuccessHTML(namespace), {
        headers: { 'Content-Type': 'text/html' },
      });
    }
    if (method === 'GET' && path === '/api/v1/subscribe/cancelled') {
      return new Response(subscribeCancelledHTML(), {
        headers: { 'Content-Type': 'text/html' },
      });
    }

    // --- Book purchase routes ---

    // Book checkout (unauthenticated — creates Stripe session).
    if (method === 'POST' && path === '/api/v1/books/checkout') {
      return handleBookCheckout(request, env);
    }

    // Poll for download URL after checkout (used by success page).
    // Reads from our own D1 by Stripe session ID — no Stripe round-trip,
    // works even when no Customer object exists on the session.
    if (method === 'GET' && path === '/api/v1/books/checkout/download-url') {
      const sessionId = url.searchParams.get('session_id');
      if (!sessionId) {
        return new Response(JSON.stringify({ error: 'session_id required' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      try {
        const row = await downloadsDb.findBySessionId(env.DB, sessionId);
        const downloadUrl = (row && row.download_token)
          ? `https://reginald.allabout.network/api/v1/books/download/${row.download_token}`
          : null;
        return new Response(JSON.stringify({ download_url: downloadUrl }), {
          headers: { 'Content-Type': 'application/json' },
        });
      } catch {
        return new Response(JSON.stringify({ download_url: null }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    // Book purchase success page.
    if (method === 'GET' && path === '/api/v1/books/checkout/success') {
      const product = url.searchParams.get('product') || 'pdf';
      const sessionId = url.searchParams.get('session_id') || '';
      return new Response(bookSuccessPageHTML(product, sessionId), {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }

    // --- Book download routes ---

    // Download landing page (unauthenticated — token in URL).
    const downloadPageMatch = path.match(/^\/api\/v1\/books\/download\/([a-f0-9]{16})$/);
    if (method === 'GET' && downloadPageMatch) {
      return handleDownloadPage(request, env, downloadPageMatch[1]);
    }

    // Download PDF file (unauthenticated — token in URL).
    const downloadFileMatch = path.match(/^\/api\/v1\/books\/download\/([a-f0-9]{16})\/file$/);
    if (method === 'GET' && downloadFileMatch) {
      return handleDownloadFile(request, env, downloadFileMatch[1]);
    }

    // Download link status (unauthenticated — for live UI updates).
    const downloadStatusMatch = path.match(/^\/api\/v1\/books\/download\/([a-f0-9]{16})\/status$/);
    if (method === 'GET' && downloadStatusMatch) {
      return handleDownloadStatus(request, env, downloadStatusMatch[1]);
    }

    // Generate download link (authenticated).
    if (method === 'POST' && path === '/api/v1/books/generate-link') {
      return handleGenerateLink(request, env);
    }

    // All other GET requests → GitHub proxy (read-side: static JSON, index.html, etc.)
    return handleMxSubdomain(request, url, 'reginald', env);
  }

  // mx.allabout.network and content.allabout.network → GitHub raw mx-outputs repo
  if (env.MX_OUTPUTS_HOSTNAME) {
    if (publicHostname === 'mx.allabout.network') {
      if (url.pathname === '/books/download-intro') {
        return handleFreeBookDownload(request, env);
      }
      if (url.pathname.startsWith('/api/v1/lead/')) {
        return handleLeadCapture(request, env, url);
      }
      return handleMxSubdomain(request, url, 'mx-site', env);
    }
    if (publicHostname === 'content.allabout.network') {
      return handleMxSubdomain(request, url, 'content', env);
    }
  }

  // Redirect all /mx/* paths to mx.allabout.network (served from mx-outputs/mx-site/)
  if (url.pathname.startsWith('/mx/') || url.pathname === '/mx') {
    const redirectUrl = new URL(request.url);
    redirectUrl.hostname = 'mx.allabout.network';
    const remaining = url.pathname.replace(/^\/mx\/?/, '');

    // Specific path mappings for old URLs
    const mxRedirects = {
      '': '/',
      'index.html': '/learn/mx-principles.html',
      'coming-soon.html': '/books/',
      'coming-soon.cog.html': '/books/',
      'mx-principles-menu.html': '/learn/mx-principles.html',
      'principles-changed-how-i-build.html': '/blog/principles-changed-how-i-build.html',
      'mx-introduction-chapter.pdf': '/books/mx-introduction-chapter.pdf',
      'the-books/index.html': '/books/',
      'the-books/introduction.html': '/books/introduction.html',
      'the-books/handbook.html': '/books/handbook.html',
      'the-books/protocols.html': '/books/protocols.html',
      'the-books/the-author.html': '/books/the-author.html',
      'the-books/training-vs-inference.html': '/books/training-vs-inference.html',
      'online-material/index.html': '/books/footnotes.html',
      'online-material/appendices/index.html': '/books/appendices/',
      'printworks/': '/about/printworks.html',
      'printworks/index.html': '/about/printworks.html',
      'sitemap.xml': '/sitemap.xml',
    };

    // Check exact match first
    if (mxRedirects[remaining] !== undefined) {
      redirectUrl.pathname = mxRedirects[remaining];
    } else if (remaining.startsWith('online-material/appendices/')) {
      // Appendix files: /mx/online-material/appendices/X → /books/appendices/X
      redirectUrl.pathname = remaining.replace('online-material/appendices/', '/books/appendices/');
    } else if (remaining.startsWith('bookshop')) {
      // Legacy bookshop path
      redirectUrl.pathname = remaining.replace(/^bookshop/, '/books') || '/books/';
    } else if (remaining.startsWith('cognovamx-website/')) {
      // Legacy cognovamx-website path
      redirectUrl.pathname = remaining.replace(/^cognovamx-website/, '/learn');
    } else {
      // Default: redirect to mx.allabout.network root
      redirectUrl.pathname = '/';
    }

    return new Response(null, {
      status: 301,
      headers: { Location: redirectUrl.toString() },
    });
  }

  // Backward-compatible redirect: allabout.network/blogs/mx/* → mx.allabout.network/blog/*
  if (url.pathname.startsWith('/blogs/mx/')) {
    const redirectUrl = new URL(request.url);
    redirectUrl.hostname = 'mx.allabout.network';
    redirectUrl.pathname = url.pathname.replace(/^\/blogs\/mx/, '/blog');
    return new Response(null, {
      status: 301,
      headers: { Location: redirectUrl.toString() },
    });
  }

  // Backward-compatible redirect: allabout.network/reginald/* → reginald.allabout.network/*
  if (url.pathname.startsWith('/reginald/') || url.pathname === '/reginald') {
    const redirectUrl = new URL(request.url);
    redirectUrl.hostname = 'reginald.allabout.network';
    redirectUrl.pathname = url.pathname.replace(/^\/reginald/, '') || '/';
    return new Response(null, {
      status: 301,
      headers: { Location: redirectUrl.toString() },
    });
  }

  if (url.port) {
    // Cloudflare opens a couple more ports than 443, so we redirect visitors
    // to the default port to avoid confusion.
    // https://developers.cloudflare.com/fundamentals/reference/network-ports/#network-ports-compatible-with-cloudflares-proxy
    const redirectTo = new URL(request.url);
    redirectTo.port = '';
    return new Response(`Moved permanently to ${redirectTo.href}`, {
      status: 301,
      headers: {
        location: redirectTo.href,
      },
    });
  }

  // Root path: serve the homepage document at `/` itself. The origin answers
  // `/` with a redirect to /index.html, while the page's canonical is `/`, so
  // redirecting here put a redirect behind the sitemap entry and the canonical.
  // Rewrite internally and keep the public address at `/`.
  if (url.pathname === '/' || url.pathname === '') {
    url.pathname = '/index.html';
  }

  const siteRedirect = resolveSiteRedirect(url.pathname);
  if (siteRedirect) {
    return Response.redirect(new URL(siteRedirect, url).toString(), 301);
  }

  if (url.pathname.startsWith('/drafts/')) {
    return new Response('Not Found', { status: 404 });
  }

  // --- Language redirect (before origin fetch) ---
  // Fetch language config from mx-outputs (reginald API) with 1-hour edge cache
  try {
    const configUrl = new URL('/reginald/api/v1/language-config.json', url);
    configUrl.hostname = env.MX_OUTPUTS_HOSTNAME || env.ORIGIN_HOSTNAME;
    const configResp = await fetch(configUrl, { cf: { cacheTtl: 3600 } });
    if (configResp.ok) {
      const langConfig = await configResp.json();
      const match = findLanguageSite(url.pathname, langConfig.sites);
      if (match) {
        const { site, remainingPath } = match;
        // Skip if already on a language path
        const langPattern = new RegExp(`^/(${site.languages.join('|')})/`);
        if (!langPattern.test(remainingPath) && shouldLanguageRedirect(remainingPath, site)) {
          const acceptLang = request.headers.get('Accept-Language') || '';
          const targetLang = detectLanguage(acceptLang, site.languages, site.default);
          const redirectUrl = new URL(request.url);
          redirectUrl.pathname = `${site.pathPrefix}/${targetLang}/`;
          return new Response(null, {
            status: 302,
            headers: {
              Location: redirectUrl.toString(),
              'Cache-Control': 'no-cache',
            },
          });
        }
      }
    }
  } catch (_langErr) {
    // Language redirect is non-critical — fall through to normal request handling
  }

  if (isRUMRequest(url)) {
    // only allow GET, POST, OPTIONS
    if (!['GET', 'POST', 'OPTIONS'].includes(request.method)) {
      return new Response('Method Not Allowed', { status: 405 });
    }
  }

  const extension = getExtension(url.pathname);
  // remember original search params
  const savedSearch = url.search;
  // sanitise search params
  const { searchParams } = url;
  if (isMediaRequest(url)) {
    Array.from(searchParams.keys()).forEach((key) => {
      if (!['format', 'height', 'optimize', 'width'].includes(key)) {
        searchParams.delete(key);
      }
    });
  } else if (extension === 'json') {
    Array.from(searchParams.keys()).forEach((key) => {
      if (!['limit', 'offset', 'sheet'].includes(key)) {
        searchParams.delete(key);
      }
    });
  } else {
    // neither media nor json request: strip search params
    url.search = '';
  }
  searchParams.sort();

  url.hostname = env.ORIGIN_HOSTNAME;
  if (!url.origin.match(/^https?:\/\/main--.*--.*\.(?:aem|hlx)\.(?:live|page)/)) {
    return new Response('Invalid ORIGIN_HOSTNAME', { status: 500 });
  }

  const req = new Request(url, request);
  req.headers.set('x-forwarded-host', req.headers.get('host'));
  req.headers.set('x-byo-cdn-type', 'cloudflare');
  // Request uncompressed from origin — the worker modifies HTML as text,
  // so compressed responses cause double-encoding issues with cacheEverything
  req.headers.set('Accept-Encoding', 'identity');
  if (env.PUSH_INVALIDATION !== 'disabled') {
    req.headers.set('x-push-invalidation', 'enabled');
  }
  if (env.ORIGIN_AUTHENTICATION) {
    req.headers.set('authorization', `token ${env.ORIGIN_AUTHENTICATION}`);
  }

  let resp = await fetch(req, {
    method: req.method,
    cf: {
      // cf doesn't cache html by default: need to override the default behaviour
      cacheEverything: true,
    },
  });


  // Markdown for Agents: short-circuit when client requests markdown, so
  // Cloudflare's native converter can transform the origin HTML response.
  // Skipping Worker HTML transforms here is safe — they add chrome (JSON-LD,
  // picture placeholders, metadata tweaks) that gets stripped on MD conversion.
  if ((request.headers.get('accept') || '').includes('text/markdown')) {
    return resp;
  }

  // Only process HTML responses for content transformations
  const contentType = resp.headers.get('content-type');
  if (contentType && contentType.includes('text/html')) {
    // Get HTML text for pure string processing
    let htmlText = await resp.text();

    // CRITICAL ORDER: Apply transformations (ADD content) FIRST
    // 1. Transform: Replace picture placeholders
    htmlText = replacePicturePlaceholder(htmlText);

    // 2. Transform: Inject JSON-LD structured data
    htmlText = injectJsonLd(htmlText, publicHostname);

    // 2a. Transform: the signed CPS Record, MX head metadata and Fact spans.
    // Applied after the transforms that change body text, so the page carries
    // its Record only when its canonical text matches the signed contentHash;
    // a stale entry (origin Last-Modified moved on) is not applied.
    if (CPS_HOSTS.includes(publicHostname) && env.CONTENT_PROVENANCE_R2) {
      const entry = await loadPageEntry(env, url.pathname);
      htmlText = applyContentProvenance(htmlText, entry, resp.headers.get('last-modified'));
    }

    // 2b. Transform: head defaults (colour-scheme, html lang)
    htmlText = injectHeadDefaults(htmlText);

    // 3. Transform: Inject Speculation Rules for near-instant navigation
    htmlText = injectSpeculationRules(htmlText);

    // CRITICAL ORDER: Apply removals (DELETE content) LAST
    // 4. Clean: Remove non-social metadata tags
    htmlText = removeNonSocialMetadata(htmlText);

    // 5. Clean: Remove HTML comments (must be last to preserve triggers for transforms)
    htmlText = removeHtmlComments(htmlText);

    // Create new response with processed HTML
    // Must strip content-encoding and content-length: resp.text() auto-decompresses
    // but the original headers still claim compressed encoding and size
    const processedHeaders = new Headers(resp.headers);
    processedHeaders.delete('content-encoding');
    processedHeaders.delete('content-length');
    resp = new Response(htmlText, {
      status: resp.status,
      statusText: resp.statusText,
      headers: processedHeaders,
    });
  }

  // Markdown alternate: prepend the frontmatter that points back to the
  // signed Record, under the same freshness rule as the HTML.
  if (contentType && contentType.includes('text/markdown') && url.pathname.endsWith('.md')
    && resp.status === 200 && CPS_HOSTS.includes(publicHostname) && env.CONTENT_PROVENANCE_R2) {
    const entry = await loadPageEntry(env, url.pathname);
    if (entry) {
      const markdown = applyMarkdownFrontmatter(await resp.text(), entry, resp.headers.get('last-modified'));
      const mdHeaders = new Headers(resp.headers);
      mdHeaders.delete('content-encoding');
      mdHeaders.delete('content-length');
      resp = new Response(markdown, { status: resp.status, statusText: resp.statusText, headers: mdHeaders });
    }
  }

  // Create new Response for header modifications
  resp = new Response(resp.body, resp);

  if (resp.status === 301 && savedSearch) {
    const location = resp.headers.get('location');
    if (location && !location.match(/\?.*$/)) {
      resp.headers.set('location', `${location}${savedSearch}`);
    }
  }

  if (resp.status === 304) {
    // 304 Not Modified - remove CSP header
    resp.headers.delete('Content-Security-Policy');
  }

  resp.headers.delete('age');
  resp.headers.delete('x-robots-tag');

  // Add CORS headers
  resp.headers.set('Access-Control-Allow-Origin', '*');
  resp.headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  resp.headers.set('Access-Control-Allow-Headers', 'Content-Type');

  // Add security headers
  resp.headers.set('X-Frame-Options', 'SAMEORIGIN');
  resp.headers.set('X-Content-Type-Options', 'nosniff');
  if (contentType && contentType.includes('text/html')) {
    resp.headers.set('Content-Security-Policy', CSP);
  }

  // /mx/ CSP removed — all /mx/ paths now 301-redirect to mx.allabout.network

  // Block AI agents and crawlers from indexing PDFs (proprietary content)
  if (url.pathname.toLowerCase().endsWith('.pdf')) {
    resp.headers.set('X-Robots-Tag', 'noindex, nofollow');
  }

  // Add worker version header
  resp.headers.set('cfw', WORKER_VERSION);

  // llms.txt and llms-full.txt wrapped in real HTML so Common Crawl ingests
  // them. Matches any path ending in either filename (/llms.txt, /blog/llms.txt,
  // /llms-full.txt, /docs/llms-full.txt). url.hostname has been rewritten to
  // ORIGIN_HOSTNAME above — use the captured publicHostname so canonical/title
  // reflect the public domain.
  if (isAgentDirectoryFile(url.pathname)) resp.headers.append('Vary', 'User-Agent');
  if (isAgentDirectoryFile(url.pathname) && resp.ok && wantsLlmsTxtAsHtml(request)) {
    const original = await resp.text();
    const publicUrl = new URL(url);
    publicUrl.hostname = publicHostname;
    const wrapped = wrapLlmsTxtAsHtml(original, publicUrl.toString());
    resp = new Response(wrapped, {
      status: resp.status,
      statusText: resp.statusText,
      headers: resp.headers,
    });
    resp.headers.set('Content-Type', 'text/html; charset=utf-8');
    resp.headers.delete('Content-Length');
  }

  return resp;
};

// --- REGINALD scheduled handlers ---

/**
 * Daily cron (02:00 UTC): suspend subscriptions past grace period.
 * @param {object} env
 */
async function runSubscriptionExpiry(env) {
  const expired = await subscriptionsDb.findExpiredGrace(env.DB);

  for (const sub of expired) {
    await subscriptionsDb.updateByStripeId(env.DB, sub.stripe_subscription_id, {
      status: 'suspended',
    });
    await publishersDb.updateStatus(env.DB, sub.publisher_id, 'suspended');
    await audit.log(env.DB, sub.publisher_id, 'subscription_suspended', {
      reason: 'grace_period_expired',
      grace_period_end: sub.grace_period_end,
    });
    console.log(`Suspended publisher ${sub.namespace} — grace period expired`);
  }

  if (expired.length > 0) {
    console.log(`Cron: suspended ${expired.length} expired subscription(s)`);
  }
}

// --- REGINALD success/cancelled HTML pages ---

function subscribeSuccessHTML(namespace) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>MX-Reginald — Subscription Active</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; max-width: 600px; margin: 80px auto; padding: 0 20px; color: #333; }
    h1 { color: #1a7f37; }
    .warning { color: #9a6700; background: #fff8c5; border: 1px solid #d4a72c; border-radius: 6px; padding: 12px; margin: 16px 0; }
  </style>
</head>
<body>
  <h1>Subscription Active</h1>
  <p>Your MX-Reginald publisher listing for <strong>${namespace}</strong> is now active.</p>
  <p>Your API token has been generated. Check your email for setup instructions, or use the <code>/api/v1/publisher/status</code> endpoint to verify your subscription.</p>
  <div class="warning">
    <strong>Important:</strong> Store your API token securely. It cannot be retrieved again. If lost, use the token rotation endpoint to generate a new one.
  </div>
  <p><a href="https://reginald.allabout.network">Return to MX-Reginald</a></p>
</body>
</html>`;
}

function subscribeCancelledHTML() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>MX-Reginald — Checkout Cancelled</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; max-width: 600px; margin: 80px auto; padding: 0 20px; color: #333; }
  </style>
</head>
<body>
  <h1>Checkout Cancelled</h1>
  <p>Your subscription checkout was cancelled. No charges were made.</p>
  <p>You can restart the process at any time by calling <code>POST /api/v1/subscribe</code>.</p>
  <p><a href="https://reginald.allabout.network">Return to MX-Reginald</a></p>
</body>
</html>`;
}

/**
 * Book purchase success page — MX-compliant.
 * Polls Stripe customer metadata for the download URL stored by the webhook.
 */
function bookSuccessPageHTML(product, sessionId) {
  const isPdf = product === 'pdf';
  const pageUrl = 'https://reginald.allabout.network/api/v1/books/checkout/success';
  return `<!DOCTYPE html>
<html lang="en-GB" dir="ltr">
<head>
  <!-- Layer 1: Document Fundamentals -->
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Purchase Complete — MX: The Handbook | CogNovaMX</title>
  <meta name="author" content="Tom Cranstoun">
  <meta name="description" content="Thank you for purchasing MX: The Handbook.">
  <link rel="canonical" href="${pageUrl}">

  <!-- Layer 4: Robots and Discovery -->
  <meta name="robots" content="noindex, nofollow">
  <link rel="llms-txt" href="/llms.txt">

  <!-- Layer 5: MX Carrier Tags -->
  <meta name="mx:status" content="active">
  <meta name="mx:contentType" content="document">
  <meta name="mx:content-policy" content="no-extraction">

  <!-- Layer 7: Styles -->
  <style>
    *, *::before, *::after { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #f8f9fa;
      color: #1a1a2e;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    .card {
      background: #fff;
      border-radius: 12px;
      box-shadow: 0 4px 24px rgba(0,0,0,0.08);
      max-width: 520px;
      width: 100%;
      overflow: hidden;
    }
    .card-header {
      background: linear-gradient(135deg, #1a7f37 0%, #2ea043 100%);
      color: #fff;
      padding: 32px 24px;
      text-align: center;
    }
    .card-header h1 { font-size: 1.5rem; font-weight: 600; margin-bottom: 4px; }
    .card-header p { font-size: 0.95rem; opacity: 0.9; }
    .card-body { padding: 32px 24px; }
    .card-body p { margin-bottom: 1rem; line-height: 1.6; }
    .download-link {
      display: block;
      text-align: center;
      padding: 16px;
      margin: 24px 0;
      background: #1a7f37;
      color: #fff;
      border-radius: 8px;
      font-size: 1.1rem;
      font-weight: 600;
      text-decoration: none;
      transition: background 0.2s;
    }
    .download-link:hover { background: #158a32; }
    .info-box {
      background: #f0f8ff;
      border: 1px solid #c8e1ff;
      border-radius: 8px;
      padding: 16px;
      margin: 16px 0;
    }
    .card-footer {
      padding: 16px 24px;
      text-align: center;
      font-size: 0.8rem;
      color: #999;
      border-top: 1px solid #eee;
    }
    .card-footer a { color: #666; text-decoration: none; }
    .loading { color: #666; font-style: italic; }
  </style>
</head>
<body>
  <main>
    <article class="card">
      <header class="card-header">
        <h1>Thank You</h1>
        <p>Your purchase of MX: The Handbook is confirmed</p>
      </header>

      <section class="card-body" aria-label="Purchase details">
        ${isPdf ? `
        <p>Your PDF download link is being prepared. You will also receive it by email.</p>
        <div id="download-area">
          <p class="loading" aria-live="polite">Preparing your download link&hellip;</p>
        </div>
        <div class="info-box" role="note">
          <p><strong>Download details:</strong> Your link is valid for 4 downloads over 14 days. Save your PDF once downloaded.</p>
        </div>
        ` : `
        <p>Your physical copy of MX: The Handbook will be dispatched to the shipping address you provided.</p>
        <div class="info-box" role="note">
          <p><strong>What happens next:</strong> Our printworks team will process your order and send you a shipping confirmation by email.</p>
        </div>
        `}
        <p>A confirmation email has been sent to your email address.</p>
        <p><a href="https://mx.allabout.network/books/">Browse our other books</a></p>
      </section>

      <footer class="card-footer">
        <p>&copy; <a href="https://allabout.network">CogNovaMX Ltd</a> &mdash; Making the web, and everything you publish beyond it, work for everyone and everything that uses it.</p>
      </footer>
    </article>
  </main>

  ${isPdf ? `
  <script>
  (function () {
    // Poll Stripe for the download URL stored in customer metadata by the webhook.
    var sessionId = '${sessionId}';
    if (!sessionId) return;

    var area = document.getElementById('download-area');
    var attempts = 0;
    var maxAttempts = 20;

    function poll() {
      attempts++;
      fetch('/api/v1/books/checkout/download-url?session_id=' + encodeURIComponent(sessionId))
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (data.download_url) {
            area.innerHTML = '<a href="' + data.download_url + '" class="download-link">Download Your PDF</a>';
          } else if (attempts < maxAttempts) {
            setTimeout(poll, 2000);
          } else {
            area.innerHTML = '<p>Your download link will be sent to your email shortly.</p>';
          }
        })
        .catch(function () {
          area.innerHTML = '<p>Your download link will be sent to your email shortly.</p>';
        });
    }

    setTimeout(poll, 3000);
  })();
  </script>
  ` : ''}

</body>
</html>`;
}

export default {
  fetch: handleRequest,
  async scheduled(event, env, ctx) {
    // Daily at 02:00 UTC — suspend expired subscriptions
    if (event.cron === '0 2 * * *') {
      await runSubscriptionExpiry(env);
    }
    // Monthly on 1st at 03:00 UTC — run aliveness checks
    if (event.cron === '0 3 1 * *') {
      await runAlivenessChecks(env);
    }
    // Hourly at :05 — forward ai_visits to GA4 Measurement Protocol
    // for every row in ga4_connectors where enabled=1.
    if (event.cron === '5 * * * *') {
      await runGa4Connector(env);
    }
  },
};
