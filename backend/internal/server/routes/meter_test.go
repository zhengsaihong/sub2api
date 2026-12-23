package routes

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/Wei-Shaw/sub2api/internal/handler"
	"github.com/alicebob/miniredis/v2"
	"github.com/gin-gonic/gin"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/require"
)

func TestMeterRoutes(t *testing.T) {
	r := gin.New()
	db := redis.NewClient(&redis.Options{Addr: miniredis.RunT(t).Addr()})
	defer db.Close()
	RegisterMeterRoutes(r, &handler.GatewayHandler{}, func(c *gin.Context) { c.AbortWithStatus(http.StatusUnauthorized) }, db)
	get := func(url string, status int) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest("GET", url, nil))
		require.Equal(t, status, w.Code, url)
		return w
	}
	require.Equal(t, "/meter/", get("/meter/?api-key=example", 302).Header().Get("Location"))
	index := get("/meter/", 200)
	require.NotContains(t, index.Body.String(), `name="api-key"`)
	require.Contains(t, index.Header().Get("Content-Security-Policy"), "form-action 'none'")
	for _, asset := range []string{"app.js", "account-view.mjs", "account-pool.mjs", "pool-workspace.mjs", "portal-utils.mjs", "usage-stats.mjs"} {
		require.Contains(t, get("/meter/"+asset, 200).Header().Get("Content-Type"), "javascript")
	}
	get("/meter/api/config", 200)
	get("/meter/api/pool?api-key=example", 400)
	get("/meter/api/pool", 401)
	get("/meter/api/pool/refresh", 401)
	get("/meter/server.mjs", 404)
}
