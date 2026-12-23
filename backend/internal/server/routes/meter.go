package routes

import (
	"net/http"
	"time"

	"github.com/Wei-Shaw/sub2api/internal/handler"
	"github.com/Wei-Shaw/sub2api/internal/middleware"
	servermiddleware "github.com/Wei-Shaw/sub2api/internal/server/middleware"
	"github.com/Wei-Shaw/sub2api/internal/web"
	"github.com/gin-gonic/gin"
	"github.com/redis/go-redis/v9"
)

func RegisterMeterRoutes(r *gin.Engine, gateway *handler.GatewayHandler, auth servermiddleware.APIKeyAuthMiddleware, redisClient *redis.Client) {
	meter := r.Group("/meter", func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		c.Header("Referrer-Policy", "no-referrer")
	})
	meter.GET("", web.ServeMeter)
	meter.GET("/", web.ServeMeter)
	meter.GET("/:asset", web.ServeMeter)
	api := meter.Group("/api", func(c *gin.Context) {
		if c.Request.URL.RawQuery != "" || c.Request.ContentLength != 0 {
			c.AbortWithStatus(http.StatusBadRequest)
		}
	})
	api.GET("/config", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"configured": true, "accountPoolConfigured": true, "quotaResetConfigured": false})
	})
	api.GET("/pool", middleware.NewRateLimiter(redisClient).Limit("meter-pool", 120, time.Minute), gin.HandlerFunc(auth), gateway.MeterPool)
	api.GET("/pool/refresh", middleware.NewRateLimiter(redisClient).Limit("meter-pool-refresh", 12, time.Minute), gin.HandlerFunc(auth), gateway.RefreshMeterPool)
}
