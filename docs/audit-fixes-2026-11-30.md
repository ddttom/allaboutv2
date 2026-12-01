---
title: "Audit fixes, 2026-11-30: what the code fixes and what authors must change"
description: "Findings from the 2026-11-30 full-site audit of allabout.network, split into fixes made in this repository and edits that belong in the authored documents."
author: Tom Cranstoun
created: 2026-11-30
modified: 2026-11-30
version: "1.0"
type: info-doc
mx:
  status: active
  canonicalUri: https://raw.githubusercontent.com/ddttom/allaboutv2/main/docs/audit-fixes-2026-11-30.md
---

# Audit fixes, 2026-11-30

The full-site audit of allabout.network (100 HTML pages) found problems that sit in two places. Those in code, styles, the worker and the sitemap index are fixed in this repository. Those in authored documents (titles, descriptions, headings, links, images) live in Document Authoring and are listed below with exact proposed text.

## Fixed in this repository

| Finding | Where fixed |
| --- | --- |
| Structured data blocks that do not parse | `plusplus/src/jsonHandler.js` replaces tokens per value instead of inside serialised text, so a quote in a description cannot break the JSON. The Dublin Core block was missing its outer braces and is now valid. |
| Empty structured data blocks | The worker removes the origin's empty `data-error` placeholder when it injects its own block; the client adds no block when nothing is left. |
| Entities not joined across pages | One `@id` each for Organization (`/#organization`), WebSite (`/#website`) and Person (`/#person-<name>`), added by the worker and the client. |
| Property gaps | Organization now carries a logo; Article now carries `isPartOf` the WebSite; entities are described once and referenced by `@id`. |
| No colour-scheme declaration | `<meta name="color-scheme" content="light">` in `head.html` and injected by the worker, plus `color-scheme: light` on `:root`. The site has no dark theme, so `light` only. |
| No Content-Security-Policy | The worker sends `Content-Security-Policy-Report-Only` on HTML. Report-only because authored blocks load third-party scripts (analytics, component libraries) that are not all known; move to enforcing once the browser console shows no legitimate source reported. |
| Colour contrast | Link colour on `bg-dark` sections (3.46:1) and the code-expander scroll hint (3.19:1) raised above 4.5:1. |
| Landmarks, heading levels, missing H1, names | `scripts/accessibility.js` runs after decoration: marks the author block and index as landmarks, repairs skipped and duplicate heading levels with `aria-level`, names empty links and unlabelled fields, adds a skip link. |
| Content only after scripts, content lost at phone width | The body is hidden until decoration finishes; a failure in decoration left it hidden. `loadPage` now reveals the body on any failure, and a `noscript` rule reveals it without scripts. |
| Sitemap lists redirecting addresses | `/` is served in place rather than redirected to `/index.html`; `mx-sitemap.xml` lists `https://mx.allabout.network/sitemap.xml` directly. |
| Canonical points to a redirect | Same fix: `/` no longer redirects. |
| Own files fail to load | Added `icons/git.svg`, `icons/corpus.svg`, `icons/Request.svg`; added a `codeexpander` alias for the `code-expander` block. |
| Broken internal links | The worker redirects `/slides.html`, `/blogs/ddt/integrations` and `/blogs/ddt/ai` in one hop. |
| Redirect chain | `/blogs/mx/content-operations` goes straight to `https://mx.allabout.network/blog/content-operations/`. |

## Needs a change in the authored documents

### Duplicate titles (10)

| Pages | Proposed titles |
| --- | --- |
| `/blogs/adobe-franklin-revolutionizing-content-management` and `/blogs/ddt/adobe-eds-revolutionizing-content-management` | Keep the second as is; retitle the first "Adobe Franklin: Revolutionising Content Management (Earlier Edition)", or redirect it to the second. |
| `/blogs/ddt/ai-powered-development` and `/blogs/ddt/eds-ai` | "AI-Powered Development: An Introspection on a Recent Presentation" and "Edge Delivery Services and AI: Notes From a Recent Presentation". |
| `/blogs/ddt/structuring-context-for-effective-ai-development` and `/notes/structuring-context-for-effective-ai-development` | Keep the first; retitle the second "Structuring Context for Effective AI Development: Working Notes". |
| `/notes/aem-sites-notes` and `/notes/eds-notes` | "AEM Sites Notes: Instructions for AI" and "Edge Delivery Services Notes: Instructions for AI". |
| `/blogs/ddt/ai/` and `/blogs/ddt/integrations/` | "AI Articles: Tom's Blog Index" and "Integrations Articles: Tom's Blog Index". |
| `/blogs/ddt/content-hello-world` and `/blogs/ddt/content-hello-world-1` | "All About Hello World" and "All About Hello World, Part 2", or unpublish the test pages. |
| `/blogs/ddt/hello-world-2` and `/blogs/ddt/hello-world-3` | "An Explanatory Web Page, Part 2" and "An Explanatory Web Page, Part 3", or unpublish. |
| `/untitled-document` and `/boya-notra-complete-usage-guide` | Delete or redirect `/untitled-document` to the guide; it is a copy. |
| `/blogs/ddt/ai/untitled-document` and `/blogs/ddt/ai/claude-shannon-the-man-behind-the-name` | Delete or redirect `/blogs/ddt/ai/untitled-document`; it is a copy. |

### Duplicate meta descriptions (9)

| Pages | Proposed descriptions |
| --- | --- |
| `/blogs/ddt/aem-development-with-ai` | "How a non-traditional AEM developer uses Cline to build AEMaaCS components with AI. Read the journey." |
| `/blogs/ddt/guide-to-aem-development-with-ai` | "A step-by-step guide to AEMaaCS development with AI assistance. Follow the setup." |
| `/blogs/ddt/ai-powered-development` | "An introspection on a recent presentation about AI-powered development. Read the lessons." |
| `/blogs/ddt/eds-ai` | "Notes on using AI with Edge Delivery Services, from a recent presentation. See what worked." |
| `/blogs/ddt/content-creator-guide-to-document-authoring-with-edge-delivery-services` | "Part 1 of the content creator series: build a page of engaging content in Document Authoring. Start here." |
| `.../content-creator-guide-...-part-2` and `.../part-3` | Use the same pattern: "Part 2 of the content creator series: <what part 2 covers>. Continue the series." and "Part 3 of ...". |
| `/notes/aem-sites-notes` and `/notes/eds-notes` | One line each stating what the notes cover, ending "Read the notes." |
| `/blogs/ddt/hello-world`, `hello-world-2`, `hello-world-3` | Unpublish the test pages, or give each a one-sentence description. |
| `/untitled-document`, `/blogs/ddt/ai/untitled-document` | Remove the copies (see titles). |

### Missing meta descriptions (3, plus one more found on re-check)

| Page | Proposed description |
| --- | --- |
| `/blogs/ddt/faq` | "Answers to common questions about Edge Delivery Services, AI development and this site. Search the FAQ." |
| `/blogs/ddt/integrations/reactjs-version-of-slide-builder` | "A React version of the slide builder for Edge Delivery Services. See how it works." |
| `/blogs/ddt/integrations/ipynbviewer` | "View Jupyter notebooks inside an Edge Delivery Services page with the ipynb-viewer block. Try the demo." |
| `/address-to-a-haggis` | "Burns's Address to a Haggis, with notes on the poem. Read it." |

### Pages with no H1 (the repair in `accessibility.js` gives the first heading level 1 for assistive technology, but the document should carry a real H1)

`/blogs/adobe-franklin-revolutionizing-content-management`, `/blogs/ddt/adobe-eds-revolutionizing-content-management`, `/blogs/ddt/five-things-to-do-do-in-york`, `/blogs/ddt/ai/why-modern-web-architecture-confuses-ai`, `/blogs/ddt/ai/the-tokenization-trap-how-ai-actually-processes-german`, `/blogs/ddt/integrations/vue-js-version-of-slide-viewer-in-gdoc`, `/blogs/ddt/integrations/ipynbviewer`, `/blogs/ddt/integrations/llms`, `/blogs/ddt/hello-world`, `/blogs/ddt/hello-world-2`, `/blogs/ddt/hello-world-3`, `/dam/dam`. Give each a Heading 1 that matches the page title.

### Other authored-content items

- `Publication date`: add the `publication-date` metadata row to each article so the generated Article carries `datePublished` (Google rich-result eligibility). The worker does not invent a date.
- `og:image` and `twitter:image` are empty on article pages; add an image in the page metadata.
- Outbound links that return 404 (for example `github.com/ddttom/webcomponents-with-eds/blob/main/docs/for-ai/debug.md`, `github.com/ddttom/webcomponents-with-eds/discussions`, `github.com/cline/cline/blob/main/src/core/prompts/system.ts`): update or remove in the source documents.
- Sitemap: `/blogs/mx/content-operations` is listed in the generated sitemap; remove the row from the sitemap source or the page index (the address now redirects in one hop).
- `/notes/aem-sites-notes` carries placeholder text and is about 1 MB of HTML; replace the filler and move the inline data to a separate file.
- "Want to know more?" section: authored as a fragment loaded by script. Place its text in the document body to have it in the served HTML.
- `/blogs/ddt/` index pages and the `.../ddt/{slug}` template: header and footer are loaded after the page, so the served HTML has an empty `<header>`. A server-side header is a larger change to the block and is not part of this branch.
