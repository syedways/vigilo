// Generate both representations from the files exercised by Vigilo's tests.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter } from "astro/markdown";
import { docs } from "../astro.config.ts";
import { writeExamples } from "./write-examples.mjs";

const examples = {
  "source-toml": ["source.toml", "toml"],
  "source-nix": ["source.nix", "nix"],
  "read-monitoring": ["read-monitoring.mjs", "js"],
  "bash-check": ["integrations/bash/check.sh", "bash"],
  "bash-config": ["integrations/bash/checks.toml", "toml"],
  "python-check": ["integrations/python/check.py", "python"],
  "python-config": ["integrations/python/checks.toml", "toml"],
  "python-package": ["integrations/python/default.nix", "nix"],
  "python-manifest": ["integrations/python/manifest.json", "json"],
  "python-request": ["integrations/python/request.json", "json"],
  "python-response": ["integrations/python/response.json", "json"],
};

const site = join(import.meta.dirname, "..");
writeExamples(site, examples);

// Give the Guides page and its Markdown export the same list, in sidebar order.
const escapeMdx = (text) => text.replace(/[\\`*_[\]{}<&]/g, "\\$&");
const groups = docs.sidebar.items.flatMap(({ label, items }) => {
  const links = items.flatMap((id) => {
    const source = readFileSync(join(site, `src/content/docs/${id}.mdx`), "utf8");
    const { title, description, draft } = parseFrontmatter(source).frontmatter;
    return draft ? [] : [`- [<GuideIcon href="${id}" /> **${escapeMdx(title)}** ${escapeMdx(description)}](/${id}/)`];
  });
  return links.length ? [`## ${escapeMdx(label)}`, links.join("\n")] : [];
});
writeFileSync(join(site, "src/content/partials/guide-list.mdx"), groups.join("\n\n") + "\n");
