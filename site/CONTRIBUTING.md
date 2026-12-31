# Writing Vigilo documentation

Write for someone who knows their terminal and is new to Vigilo. Start
with the question that brought them to the page. Give a tutorial one
working path and a visible result. In a troubleshooting guide, start with
the symptom and explain what each observation rules out. Keep defaults
and limits in the reference and link to them from the guide.

## Use the same names as the product

- A **check** asks a question. A **result** is one observation. An
  **incident** can span several observations.
- An **agent** sends heartbeats. A **source** reports named results.
  Distinguish the observation time on the source from receipt on the server.
- Use `homepage` for an HTTP check, `nas` for the backup source and
  `backup` for its job. Show an explicit check ID if the generated ID
  would be `nas-backup`.
- Put dashboard labels in **bold** and literal IDs, keys and commands in
  `code`. Use the spelling and capitalization readers will see.

Tell readers which host runs a command and what they must replace. Put
warnings before the command. Check examples against the implementation
and run them with disposable data. Show a useful failure as well as success.

## Edit and verify

Add `.mdx` pages under `site/src/content/docs/` and list them in `site/astro.config.ts`.
Give each a title and a description that explains the outcome. The build
generates the Guides index from that metadata in sidebar order. Restart
the dev server to refresh the index after editing the metadata or sidebar.

Use root-relative links with trailing slashes. Cite API operations by ID,
for example `[list checks](api.ref:api:listChecks)`. The API pages use
`site/public/openapi.json`. The build copies it over Nimbus's serialized
`/api/openapi.json` to preserve integer bounds larger than JavaScript's
safe integer range.

Set `aiGenerated: true` in the front matter of an AI-drafted guide.
Remove the field once a person has reviewed the guide for accuracy.
The homepage and generated API reference have no review label.

Edit tested examples in `site/src/examples/`. Register new files in
`site/scripts/examples.mjs` and include them in MDX with
`<Render file="examples/source-toml" />`. The script builds the partials
and downloads from the same files. It replaces `site/src/content/partials/examples/`
and `site/public/examples/` on each run. Keep hand-written files outside
those directories. Astro generates the files before reading the content
for development, builds and type checks. To regenerate them alone, run
`node scripts/examples.mjs` from `site/`.

The check command builds the site first so Nimbus lints against the current
routes. From the repository root, run the following commands and open
<http://localhost:8787/>. Compare each page with its **Markdown** link,
follow the instructions in order and try the navigation on a small screen.

```sh
mise run docs:install
mise run docs check
mise run docs typecheck
mise run docs:preview
```

For local work across checkouts, set `VIGILO_DOCS_IMAGE_CACHE` to the
same trusted, private directory outside each checkout before building.

```sh
export VIGILO_DOCS_IMAGE_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/vigilo/docs-images"
mise run docs check
```

A successful build shares newly optimized AVIF and WebP images. Other
checkouts with the same lockfile, platform and Node version can reuse them
when Astro requests the same source and transformation. Each checkout
loads only its current artwork and screenshots and keeps its own content
and build state. To reclaim space from older images, clear the dedicated
cache directory between builds. CI ignores this setting.

To test the read-only documentation tools, connect an MCP client to
`http://localhost:8787/mcp/` using Streamable HTTP. Keep the trailing
slash. Run `list_pages`, then pass a returned URL to `get_page` and
compare the result with the page's Markdown. **Copy MCP URL** always
copies the public address, even in the local preview.
