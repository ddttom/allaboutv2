---
title: "codeexpander Block (alias)"
description: "Alias of the code-expander block, so pages whose block class is written as codeexpander load it instead of returning a 404."
author: Tom Cranstoun
created: 2026-11-30
modified: 2026-11-30
version: "1.0"

type: info-doc
mx:
  status: active
  canonicalUri: https://raw.githubusercontent.com/ddttom/allaboutv2/main/blocks/codeexpander/README.md

---

# codeexpander

`codeexpander` is an alias of the [code-expander](../code-expander/README.md) block. Some authored documents name the block `Codeexpander`, which Edge Delivery Services resolves to `/blocks/codeexpander/codeexpander.js`. Before this alias existed that request returned a 404 and the block never decorated. Both files here re-export the code-expander block, so behaviour and styling stay in one place.

## Usage

Author the block as either `Code Expander` or `Codeexpander`; both render the same. New content should use `Code Expander`.

## Examples

| Codeexpander |
| --- |
| A page with `<pre><code>` blocks |

Every `<pre><code>` element on the page gets the code-expander features: syntax highlighting, copy, raw view, download and expand or collapse. See the [code-expander README](../code-expander/README.md) for the full feature list.
