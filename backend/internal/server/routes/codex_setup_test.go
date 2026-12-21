package routes

import (
	"crypto/sha256"
	"encoding/base64"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Wei-Shaw/sub2api/internal/config"
	"github.com/Wei-Shaw/sub2api/internal/server/middleware"
	"github.com/Wei-Shaw/sub2api/internal/web"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
)

func TestCodexSetupPage(t *testing.T) {
	r := gin.New()
	r.Use(middleware.SecurityHeaders(config.CSPConfig{Enabled: true}, nil))
	if web.HasEmbeddedFrontend() {
		r.Use(web.ServeEmbeddedFrontend())
	}
	RegisterCommonRoutes(r)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest("GET", "/setup.html", nil))
	require.Equal(t, 200, w.Code)
	require.Contains(t, w.Header().Get("Content-Type"), "text/html")
	require.Contains(t, w.Header().Get("Content-Security-Policy"), "connect-src 'none'")
	page := w.Body.String()
	require.Contains(t, page, "Codex 配置助手")
	head, rest, found := strings.Cut(page, "<script>")
	require.True(t, found)
	script, _, found := strings.Cut(rest, "</script>")
	require.True(t, found)
	digest := sha256.Sum256([]byte(script))
	require.Contains(t, head, "script-src 'sha256-"+base64.StdEncoding.EncodeToString(digest[:])+"'")
}
