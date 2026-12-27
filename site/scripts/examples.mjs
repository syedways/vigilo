// Generate both representations from the files exercised by Vigilo's tests.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseFrontmatter } from "astro/markdown";
import { docs } from "../astro.config.ts";

// The site and the embedded dashboard use the same artwork and font notices.
const brand = "../assets/lookout";
copyFileSync(join(brand, "fav.svg"), "public/favicon.svg");
for (const file of ["vigilo-logo-wordmark.svg", "vigilo-light-wordmark.svg"]) {
  copyFileSync(join(brand, file), join("public/lookout", file));
}
for (const file of ["dm-mono-OFL.txt", "dm-sans-OFL.txt", "inter-OFL.txt"]) {
  copyFileSync(join(brand, file), join("public/lookout/fonts", file));
}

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

const partials = "src/content/partials/examples";
mkdirSync(partials, { recursive: true });
for (const [id, [file, language]] of Object.entries(examples)) {
  const source = join("src/examples", file);
  const download = join("public/examples", file);
  mkdirSync(dirname(download), { recursive: true });
  copyFileSync(source, download);

  const title = file.replace(/^integrations\//, "");
  const code = readFileSync(source, "utf8").trimEnd();
  const markdown = [
    '```' + language + ' title="' + title + '"',
    code,
    "```",
    "",
    `[Download ${title}](/examples/${file})`,
    "",
  ];
  writeFileSync(join(partials, id + ".md"), markdown.join("\n"));
}

// Give the Guides page and its Markdown export the same list, in sidebar order.
const escapeMdx = (text) => text.replace(/[\\`*_[\]{}<&]/g, "\\$&");
const groups = docs.sidebar.items.flatMap(({ label, items }) => {
  const links = items.flatMap((id) => {
    const source = readFileSync(`src/content/docs/${id}.mdx`, "utf8");
    const { title, description, draft } = parseFrontmatter(source).frontmatter;
    return draft ? [] : [`- [<GuideIcon href="${id}" /> **${escapeMdx(title)}** ${escapeMdx(description)}](/${id}/)`];
  });
  return links.length ? [`## ${escapeMdx(label)}`, links.join("\n")] : [];
});
writeFileSync("src/content/partials/guide-list.mdx", groups.join("\n\n") + "\n");
