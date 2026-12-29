package assets

import "embed"

//go:embed dist/app.js dist/agents.js dist/sources.js dist/checks.js dist/incidents.js dist/renderer.js dist/runtime.js dist/resources.js dist/resources.css dist/app.css dist/charts.css dist/metrics.css
//go:embed dist/events.css dist/inventory.css dist/reports.css lookout
var Files embed.FS
