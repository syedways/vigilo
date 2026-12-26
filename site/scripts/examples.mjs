// Generate both representations from the files exercised by Vigilo's tests.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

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
