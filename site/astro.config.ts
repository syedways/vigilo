import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import cloudflare from "@astrojs/cloudflare";
import { defineConfig } from "astro/config";
import tailwindcss from "@tailwindcss/vite";
import nimbus, { defineConfig as defineNimbusConfig } from "@cloudflare/nimbus-docs";
import { tableScroll } from "@cloudflare/nimbus-docs/markdown";
import { generateExamples } from "./scripts/examples.mjs";
import { sharedImages } from "./scripts/image-cache.mjs";

export const docs = defineNimbusConfig({
  site: "https://vigilo.syed.page",
  title: "Vigilo",
  description: "Monitor websites, Linux resources, services, and scheduled jobs with Vigilo.",
  locale: "en",
  github: "https://github.com/syedways/vigilo",
  editPattern: "https://github.com/syedways/vigilo/edit/main/site/{path}",
  socialImageAlt: "Vigilo documentation",
  agents: { mcp: true },
  rendering: { default: "build" },
  sidebar: {
    items: [
      {
        label: "Get started",
        items: ["start/introduction", "start/try-locally", "start/first-website", "start/nixos"],
      },
      {
        label: "How Vigilo works",
        collapsed: true,
        items: [
          "concepts/server-and-agents", "concepts/checks-and-results",
          "concepts/deadlines", "concepts/incidents", "concepts/access",
        ],
      },
      {
        label: "Set up checks",
        collapsed: true,
        items: [
          "monitor/http-tcp", "monitor/machines", "monitor/resources", "monitor/systemd",
          "monitor/files-and-mounts", "monitor/jobs", "monitor/scripts", "monitor/microvms",
        ],
      },
      {
        label: "Notifications and automations",
        collapsed: true,
        items: [
          "notify/first-notification", "notify/ntfy", "notify/webhooks", "notify/automations",
          "notify/silences", "notify/independent-monitoring", "notify/switch-delivery",
        ],
      },
      {
        label: "Operate Vigilo",
        collapsed: true,
        items: [
          "operate/dashboard", "operate/investigate", "operate/missing-reports",
          "operate/queues", "operate/credentials", "operate/reload", "operate/readiness",
        ],
      },
      {
        label: "Reference",
        collapsed: true,
        items: [
          "reference/cli", "reference/server", "reference/agent", "reference/source-plans",
          "reference/local-checks", "reference/reporting-cli", "reference/integration-protocol",
          "reference/agent-protocol", "reference/monitoring-api", "reference/compatibility",
        ],
      },
    ],
  },
  api: [
    {
      collection: "api",
      spec: "./public/openapi.json",
      requireOperationId: true,
      routes: {
        convention: "resource-action-v2",
        stripPathPrefixes: ["/api/v1"],
        operations: {
          listEndpoints: "endpoints/list",
          getCheckHistory: "checks/history",
          getCheckIncident: "checks/incident",
          exportIncidents: "incidents/export",
          listIncidentTransitions: "incidents/transitions",
          listNotificationAttempts: "notifications/attempts",
          getReadiness: "readiness/retrieve",
          getServer: "server/retrieve",
          getStatus: "status/retrieve",
        },
      },
    },
  ],
});

// Keep each entry's static imports together. Pagefind stays on demand.
const groups = [
  { name: "router", test: /\/ClientRouter\.astro\?/ },
  { name: "layout", test: /\/BaseLayout\.astro\?/ },
];

export default defineConfig({
  output: "static",
  adapter: cloudflare({ configPath: "./deploy/wrangler.jsonc", prerenderEnvironment: "node", imageService: "compile" }),
  session: false,
  trailingSlash: "always",
  vite: {
    plugins: [tailwindcss()],
    environments: {
      client: {
        build: { rolldownOptions: { output: { codeSplitting: { groups } } } },
      },
    },
  },
  integrations: [
    {
      name: "vigilo:examples",
      hooks: {
        // The generator uses this config for the sidebar. Run it once
        // the config is ready and before Nimbus reads the content.
        "astro:config:setup"({ command }) {
          if (command !== "preview") generateExamples();
        },
      },
    },
    !process.env.CI && sharedImages(),
    nimbus(docs, {
      rules: {
        "nimbus/frontmatter-shape": "error",
        "nimbus/internal-link": "error",
        "nimbus/code-block-lang": "error",
        "nimbus/description-required": "error",
        "nimbus/heading-hierarchy": "error",
      },
      markdown: {
        hastPlugins: [tableScroll()],
        features: { headingAttributes: true },
      },
    }),
    {
      name: "vigilo:page-assets",
      hooks: {
        // Nimbus writes the syntax colors after prerendering, outside Vite.
        "astro:build:done"({ dir, assets }) {
          // Preload the desktop scroll spy only where the rail is visible.
          const toc = readdirSync(new URL("_astro/", dir)).find((name) => /^toc\.client\..*\.js$/.test(name));
          const home = new URL("index.html", dir);
          const shiki = readFileSync(new URL("_nimbus/shiki.css", dir), "utf8");
          const styles = /<link rel="stylesheet" href="\/(_nimbus\/shiki\.css|_astro\/[\w.-]+\.css)">/g;
          for (const file of [...assets.values()].flat()) {
            if (!file.pathname.endsWith(".html")) continue;
            const html = readFileSync(file, "utf8");
            let result = html.replace(styles, (link, path: string) => {
              if (path === "_nimbus/shiki.css") {
                return html.includes("nb-shiki-") ? `<style>${shiki}</style>` : "";
              }
              // Inline the landing page and cache the shared sheet on articles.
              // The same transition:persist key lets the router reuse either.
              const key = `data-astro-transition-persist="${path}"`;
              if (file.href !== home.href) return link.replace("<link ", `<link ${key} `);
              return `<style ${key}>${readFileSync(new URL(path, dir), "utf8")}</style>`;
            });
            if (file.href === home.href) {
              // Only a cold homepage needs to defer the router. Keep its
              // module URL identical on subsequent client-side navigations.
              result = result.replace(
                /<script type="module" src="(\/_astro\/ClientRouter\.[\w.-]+\.js)"><\/script>/,
                '<link rel="modulepreload" href="$1" data-home-router>',
              );
            }
            if (toc && html.includes("data-nb-toc-rail")) {
              const preload = `<link rel="modulepreload" href="/_astro/${toc}" media="(min-width: 75.0625rem)">`;
              result = result.replace("</head>", `${preload}</head>`);
            }
            if (result !== html) writeFileSync(file, result);
          }
        },
      },
    },
  ],
});
