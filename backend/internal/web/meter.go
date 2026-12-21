package web

import (
	"embed"
	"net/http"
	"path"

	"github.com/gin-gonic/gin"
)

//go:embed meter/*.html meter/*.js meter/*.mjs meter/*.css meter/*.svg
var meterFS embed.FS

func ServeMeter(c *gin.Context) {
	if c.Request.URL.RawQuery != "" || c.Request.URL.Path == "/meter" {
		c.Redirect(http.StatusFound, "/meter/")
		return
	}
	asset := c.Param("asset")
	if asset == "" {
		asset = "index.html"
	}
	body, err := meterFS.ReadFile("meter/" + asset)
	if err != nil {
		c.Status(http.StatusNotFound)
		return
	}
	contentType := map[string]string{
		".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
		".html": "text/html; charset=utf-8", ".svg": "image/svg+xml",
	}[path.Ext(asset)]
	c.Header("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
	c.Data(http.StatusOK, contentType, body)
}
