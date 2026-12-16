package assets

import "embed"

//go:embed dist/app.js dist/app.css
var Files embed.FS
