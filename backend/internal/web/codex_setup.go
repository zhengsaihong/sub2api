package web

import (
	_ "embed"
	"net/http"

	"github.com/gin-gonic/gin"
)

//go:embed setup.html
var codexSetupHTML []byte

func ServeCodexSetup(c *gin.Context) {
	// The standalone HTML restricts its inline script by hash in its own CSP.
	c.Header("Content-Security-Policy", "frame-ancestors 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'")
	c.Header("Referrer-Policy", "no-referrer")
	c.Header("Cache-Control", "no-store")
	c.Data(http.StatusOK, "text/html; charset=utf-8", codexSetupHTML)
}
