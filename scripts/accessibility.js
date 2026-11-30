/**
 * Accessibility repairs applied to every page after decoration.
 *
 * Authored content is not always well formed: heading levels skip, a page has
 * no h1 or several, links wrap only an image or nothing, and form fields have
 * no label. These repairs fix the accessibility tree without changing what a
 * sighted reader sees. Each one leaves already-correct markup untouched.
 */

const HEADING_SELECTOR = 'h1, h2, h3, h4, h5, h6';

/**
 * Gives every heading a level that follows the one before it by at most one,
 * and exactly one h1 per page. Visual size is untouched: only aria-level is set.
 * @param {Element} root the element holding the page content
 */
export function repairHeadingLevels(root) {
  const headings = [...root.querySelectorAll(HEADING_SELECTOR)];
  let previous = 0;
  let seenTopLevel = false;
  headings.forEach((heading) => {
    let level = Number(heading.tagName.slice(1));
    if (level === 1 && seenTopLevel) level = 2;
    if (!seenTopLevel && previous === 0) level = 1;
    if (previous && level > previous + 1) level = previous + 1;
    if (level === 1) seenTopLevel = true;
    if (level !== Number(heading.tagName.slice(1))) {
      heading.setAttribute('aria-level', String(level));
    }
    previous = level;
  });
}

/**
 * Names links that have no text and no label, from their title or address.
 * @param {Element} root
 */
export function nameEmptyLinks(root) {
  root.querySelectorAll('a[href]').forEach((a) => {
    if (a.textContent.trim() || a.hasAttribute('aria-label') || a.hasAttribute('aria-labelledby')) return;
    const img = a.querySelector('img[alt]:not([alt=""])');
    if (img) return;
    let label = a.getAttribute('title');
    if (!label) {
      try {
        const u = new URL(a.href, window.location.href);
        label = `${u.hostname}${u.pathname}`.replace(/\/$/, '');
      } catch (e) {
        label = 'Link';
      }
    }
    a.setAttribute('aria-label', label);
  });
}

/**
 * Names form fields that have no label, from their placeholder or title.
 * @param {Element} root
 */
export function nameUnlabelledFields(root) {
  root.querySelectorAll('input, select, textarea').forEach((field) => {
    if (['hidden', 'submit', 'button', 'reset', 'image'].includes(field.type)) return;
    if (field.hasAttribute('aria-label') || field.hasAttribute('aria-labelledby')) return;
    if (field.id && root.querySelector(`label[for="${field.id}"]`)) return;
    if (field.closest('label')) return;
    const label = field.getAttribute('placeholder') || field.getAttribute('title') || field.name;
    if (label) field.setAttribute('aria-label', label);
  });
}

/**
 * Marks the page's regions so they are landmarks, not anonymous containers.
 * The author block describes the author (complementary); the first section
 * container carries main's id so a skip link can reach it.
 * @param {Element} main the main element
 */
export function markLandmarks(main) {
  if (!main.id) main.id = 'main';
  main.querySelectorAll('.bio, .bio-container').forEach((el) => {
    if (!el.hasAttribute('role')) {
      el.setAttribute('role', 'complementary');
      el.setAttribute('aria-label', 'About the author');
    }
  });
  main.querySelectorAll('.returntotop, .index').forEach((el) => {
    if (!el.hasAttribute('role')) {
      el.setAttribute('role', 'navigation');
      el.setAttribute('aria-label', el.classList.contains('index') ? 'Page index' : 'Back to top');
    }
  });
}

/**
 * Adds a skip link as the first focusable element (WCAG 2.4.1).
 * @param {Document} doc
 */
export function addSkipLink(doc) {
  if (doc.querySelector('a.skip-link')) return;
  const main = doc.querySelector('main');
  if (!main) return;
  if (!main.id) main.id = 'main';
  const link = doc.createElement('a');
  link.className = 'skip-link';
  link.href = `#${main.id}`;
  link.textContent = 'Skip to main content';
  doc.body.prepend(link);
}

/**
 * Runs every repair on a decorated page.
 * @param {Document} doc
 */
export default function repairAccessibility(doc) {
  const main = doc.querySelector('main');
  if (!main) return;
  markLandmarks(main);
  repairHeadingLevels(main);
  nameEmptyLinks(main);
  nameUnlabelledFields(main);
  addSkipLink(doc);
}
