import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function writeExamples(site, examples) {
  const partials = join(site, "src/content/partials/examples");
  const downloads = join(site, "public/examples");
  // read every source before replacing either generated directory
  const entries = Object.entries(examples).map(([id, [file, language]]) => ({
    id, file, language, source: readFileSync(join(site, "src/examples", file)),
  }));
  rmSync(partials, { recursive: true, force: true });
  rmSync(downloads, { recursive: true, force: true });
  mkdirSync(partials, { recursive: true });
  for (const { id, file, language, source } of entries) {
    const download = join(downloads, file);
    mkdirSync(dirname(download), { recursive: true });
    writeFileSync(download, source);

    const title = file.replace(/^integrations\//, "");
    const code = source.toString("utf8").trimEnd();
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
}
