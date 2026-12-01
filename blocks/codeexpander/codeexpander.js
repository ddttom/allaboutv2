import decorate from '../code-expander/code-expander.js';

/**
 * Alias for the code-expander block. Authored pages name the block
 * "codeexpander" (no hyphen), and the loader asks for
 * /blocks/codeexpander/codeexpander.js; this file serves the real block.
 * @param {Element} block The block element
 */
export default decorate;
