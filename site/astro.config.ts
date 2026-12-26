import cloudflare from "@astrojs/cloudflare";
import { defineConfig } from "astro/config";
import tailwindcss from "@tailwindcss/vite";
import nimbus, { defineConfig as defineNimbusConfig } from "@cloudflare/nimbus-docs";
import { tableScroll } from "@cloudflare/nimbus-docs/markdown";

const docs = defineNimbusConfig({
  site: "https://vigilo.syed.page",
  title: "Vigilo",
  description: "Monitor websites, services and scheduled jobs with Vigilo.",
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
        label: "Monitor systems",
        collapsed: true,
        items: [
          "monitor/http-tcp", "monitor/machines", "monitor/systemd",
          "monitor/files-and-mounts", "monitor/jobs", "monitor/scripts", "monitor/microvms",
        ],
      },
      {
        label: "Notifications and automation",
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
          "reference/server", "reference/agent", "reference/source-plans",
          "reference/local-checks", "reference/reporting-cli", "reference/integration-protocol",
          "reference/agent-protocol", "reference/monitoring-api",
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
          getCheckHistory: "checks/history",
          getCheckIncident: "checks/incident",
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

export default defineConfig({
  output: "static",
  adapter: cloudflare({ configPath: "./deploy/wrangler.jsonc", prerenderEnvironment: "node", imageService: "compile" }),
  session: false,
  trailingSlash: "always",
  vite: { plugins: [tailwindcss()] },
  prefetch: { prefetchAll: true, defaultStrategy: "hover" },
  integrations: [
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
  ],
});
