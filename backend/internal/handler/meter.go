package handler

import (
	"errors"
	"net/http"

	"github.com/Wei-Shaw/sub2api/internal/server/middleware"
	"github.com/Wei-Shaw/sub2api/internal/service"
	"github.com/gin-gonic/gin"
)

func (h *GatewayHandler) MeterPool(c *gin.Context) {
	key, ok := middleware.GetAPIKeyFromContext(c)
	if !ok || key == nil {
		c.Status(http.StatusUnauthorized)
		return
	}
	pool, err := h.gatewayService.MeterPool(c.Request.Context(), key)
	if errors.Is(err, service.ErrMeterForbidden) {
		c.Status(http.StatusForbidden)
		return
	}
	if err != nil {
		c.Status(http.StatusInternalServerError)
		return
	}
	c.JSON(http.StatusOK, gin.H{"meta": gin.H{"source": "live"}, "pool": pool})
}

func (h *GatewayHandler) RefreshMeterPool(c *gin.Context) {
	key, ok := middleware.GetAPIKeyFromContext(c)
	if !ok || key == nil {
		c.Status(http.StatusUnauthorized)
		return
	}
	if h.accountUsageService == nil {
		c.Status(http.StatusServiceUnavailable)
		return
	}
	pool, err := h.gatewayService.RefreshMeterPool(c.Request.Context(), key, h.accountUsageService)
	if errors.Is(err, service.ErrMeterForbidden) {
		c.Status(http.StatusForbidden)
		return
	}
	if err != nil {
		c.Status(http.StatusInternalServerError)
		return
	}
	c.JSON(http.StatusOK, gin.H{"meta": gin.H{"source": "live", "refreshed": true}, "pool": pool})
}
