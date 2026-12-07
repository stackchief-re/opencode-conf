# jsonc-parser (vendored)

`jsonc-parser` 3.3.1 — scanner and parser for JSON with comments, the one VS Code
uses. MIT, see `LICENSE.md`.

- Source: https://github.com/microsoft/node-jsonc-parser
- Files: `lib/esm/**` from the npm package `jsonc-parser@3.3.1`
- Only change: relative imports got the `.js` extension (`from './impl/format'`
  → `from './impl/format.js'`), so the files load as native ES modules in Node
  and in a browser without a bundler.

Used by `lib/jsonc.mjs`. Do not edit by hand; to update, download the new
`lib/esm` files, apply the same extension fix, and run `bin\node.exe test\engine.mjs`.
