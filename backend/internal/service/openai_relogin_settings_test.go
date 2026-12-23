package service

import (
	"context"
	"testing"
)

func TestOpenAIReloginConfigDefaultsAndRoundTrip(t *testing.T) {
	settings := &twoFAImportSettings{}
	svc := NewOpenAITwoFAImportService(settings)

	defaults, err := svc.GetConfig(context.Background())
	if err != nil {
		t.Fatalf("get default config: %v", err)
	}
	if defaults.ReloginEndpoint != defaultOpenAIReloginConfig().ReloginEndpoint {
		t.Fatalf("default endpoint = %q", defaults.ReloginEndpoint)
	}
	desired := OpenAIReloginConfig{
		ReloginEndpoint: "https://relogin.example.test/api/v1/relogin",
		ReloginHeaders: map[string]string{
			"Authorization": "Bearer synthetic-test-token",
			"X-Client":      "{{uuid}}",
		},
	}
	if _, err := svc.SaveConfig(context.Background(), desired); err != nil {
		t.Fatalf("save config: %v", err)
	}
	loaded, err := svc.GetConfig(context.Background())
	if err != nil {
		t.Fatalf("reload config: %v", err)
	}
	if loaded.ReloginEndpoint != desired.ReloginEndpoint ||
		loaded.ReloginHeaders["Authorization"] != desired.ReloginHeaders["Authorization"] ||
		loaded.ReloginHeaders["X-Client"] != desired.ReloginHeaders["X-Client"] {
		t.Fatalf("loaded config = %+v", loaded)
	}

	shared := &OpenAIOAuthReauthService{settings: settings}
	endpoint, headers, err := shared.sessionStudioConfig(context.Background())
	if err != nil {
		t.Fatalf("session studio config: %v", err)
	}
	if endpoint != desired.ReloginEndpoint || headers["Authorization"] != desired.ReloginHeaders["Authorization"] {
		t.Fatalf("shared session studio config = %q, %#v", endpoint, headers)
	}
}

func TestOpenAIReloginConfigRejectsUnsafeValuesBeforeWrite(t *testing.T) {
	settings := &twoFAImportSettings{values: map[string]string{}}
	svc := NewOpenAITwoFAImportService(settings)
	for _, cfg := range []OpenAIReloginConfig{
		{ReloginEndpoint: "http://login.example.test", ReloginHeaders: map[string]string{}},
		{ReloginEndpoint: "https://user:secret@login.example.test", ReloginHeaders: map[string]string{}},
		{ReloginEndpoint: "https://login.example.test?secret=value", ReloginHeaders: map[string]string{}},
		{ReloginEndpoint: "https://login.example.test#fragment", ReloginHeaders: map[string]string{}},
		{ReloginEndpoint: "https://login.example.test", ReloginHeaders: map[string]string{"Host": "other.example.test"}},
		{ReloginEndpoint: "https://login.example.test", ReloginHeaders: map[string]string{"X-Key": "value\r\nInjected: value"}},
	} {
		if _, err := svc.SaveConfig(context.Background(), cfg); err == nil {
			t.Fatalf("expected invalid config rejection for %+v", cfg)
		}
	}
	if len(settings.values) != 0 {
		t.Fatalf("invalid config was persisted: %#v", settings.values)
	}
}

func TestResolveOpenAIReloginHeadersReusesClientID(t *testing.T) {
	headers := resolveOpenAIReloginHeaders(map[string]string{
		"X-Session-Studio-Relogin": "1",
		"X-Session-Studio-Client":  "{{uuid}}",
	})
	if headers["X-Session-Studio-Relogin"] != "1" {
		t.Fatalf("static header changed: %#v", headers)
	}
	if headers["X-Session-Studio-Client"] == "" || headers["X-Session-Studio-Client"] == "{{uuid}}" {
		t.Fatalf("client id was not resolved: %#v", headers)
	}
}
