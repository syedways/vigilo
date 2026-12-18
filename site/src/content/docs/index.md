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
    - text: Get started
      link: /docs/introduction/
      icon: right-arrow
    - text: GitHub
      link: https://github.com/syedways/vigilo
      icon: github
      variant: secondary
---

<nav class="vigilo-guides" aria-label="Monitoring guides">
  <a href="/reference/configuration/#monitor-http-and-tcp-endpoints">
    <strong>Monitor a service</strong>
    <span>Check HTTP responses or test TCP connections.</span>
  </a>
  <a href="/reference/configuration/#set-up-agent-reporting">
    <strong>Connect a machine</strong>
    <span>See when the Vigilo agent last checked in.</span>
  </a>
  <a href="/reference/http-api/">
    <strong>Use the API</strong>
    <span>Use monitoring data in your tools and workflows.</span>
  </a>
</nav>
