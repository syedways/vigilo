package assets

import "embed"

//go:embed dist/app.js dist/agents.js dist/sources.js dist/checks.js dist/incidents.js dist/app.css lookout
var Files embed.FS
