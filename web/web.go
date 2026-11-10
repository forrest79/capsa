// Package web embeds the browser application.
package web

import (
	"embed"
	"io/fs"
)

//go:embed static
var files embed.FS

// Static holds the files served to the browser.
var Static, _ = fs.Sub(files, "static")
