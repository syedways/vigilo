---
title: Vigilo
description: Self-hosted monitoring for the systems you run.
editUrl: false
head:
  - tag: title
    content: Vigilo — Self-hosted monitoring
template: splash
hero:
  title: >-
    <span class="vigilo-name">Vigilo</span>
    <span class="vigilo-headline">Self-hosted monitoring</span>
  tagline: See what failed, when it happened, and when it recovered.
  image:
    html: >-
      <img src="/vigilo.svg" alt="" width="128" height="128" fetchpriority="high" />
  actions:
    - text: Try Vigilo locally
      link: /docs/try-locally/
      icon: right-arrow
    - text: GitHub
      link: https://github.com/syedways/vigilo
      icon: github
      variant: secondary
---

<nav class="vigilo-guides" aria-label="Monitoring guides">
  <a href="/docs/introduction/">
    <strong>Monitor a website</strong>
    <span>Start with a URL or use the NixOS module.</span>
  </a>
  <a href="/guides/source-plan/">
    <strong>Monitor a machine</strong>
    <span>Check services, files and mounts or track a scheduled job.</span>
  </a>
  <a href="/reference/local-checks/#install-a-standalone-script">
    <strong>Run a custom check</strong>
    <span>Use a script’s exit status to report health.</span>
  </a>
  <a href="/reference/reporting-cli/#diagnose-a-missing-report">
    <strong>Find a missing report</strong>
    <span>Inspect the local queue and retry a delivery.</span>
  </a>
  <a href="/reference/configuration/#test-a-notification">
    <strong>Test a notification</strong>
    <span>Send a sample to a webhook or ntfy topic.</span>
  </a>
  <a href="/reference/http-api/#investigate-an-incident">
    <strong>Investigate an incident</strong>
    <span>Compare check policy, deadlines and delivery attempts through the API.</span>
  </a>
</nav>
