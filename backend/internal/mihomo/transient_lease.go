package mihomo

import (
	"context"
	"errors"
)

type TransientLease struct {
	ProxyURL string
	Release  func()
}

// AcquireBPSTransientLease is unavailable in this deployment. Credential
// Operations uses the account's configured proxy or direct egress.
func AcquireBPSTransientLease(context.Context, string) (*TransientLease, error) {
	return nil, errors.New("managed Mihomo proxy is not configured")
}
