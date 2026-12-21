package assets

import "embed"

//go:embed dist/app.js dist/agents.js dist/checks.js dist/incidents.js dist/app.css
var Files embed.FS
