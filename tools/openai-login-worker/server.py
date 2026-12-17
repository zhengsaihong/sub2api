#!/usr/bin/env python3
"""OpenAI password/TOTP login worker for the Sub2API 2FA batch import.

Implements the small NDJSON relogin protocol consumed by the Sub2API backend
service (OPENAI_TWO_FA_LOGIN_ENDPOINT):

    POST /login  {"action":"start","email":...,"auth_mode":"password_2fa",
                  "password":...,"mfa_secret":...}

The response is a stream of newline-delimited JSON events:

    {"type":"progress","payload":{"stage":"starting"}}
    ...
    {"type":"result","payload":{"credential":{"access_token":...,
                                              "refresh_token":...,
                                              "id_token":...}}}

or on failure:

    {"type":"result","payload":{"error":{"code":"password_rejected",
                                         "message":"password/TOTP login failed"}}}

Credentials only ever live in memory: they are streamed to the caller and never
written to disk. Worker stdout/stderr from the Node protocol runner is captured
per request and discarded; error text is reduced to short stage/reason tokens so
passwords or tokens can never leak back in an error string.
"""
from __future__ import annotations

import base64
import json
import logging
import os
import sys
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))

import openai_oauth_reauth_worker as worker  # noqa: E402

PORT = int(os.getenv("PORT", "8080"))
TOSUB2_ROOT = Path(os.getenv("TOSUB2_ROOT", "/build/tosub2")).resolve()
BEARER_TOKEN = (os.getenv("OPENAI_TWO_FA_LOGIN_WORKER_TOKEN") or os.getenv("LOGIN_WORKER_TOKEN") or "").strip()
MAX_BODY_BYTES = 64 * 1024
CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
INITIAL_LOGIN_ENDPOINT = os.getenv(
    "OPENAI_TWO_FA_INITIAL_LOGIN_ENDPOINT",
    "https://session.ameng2027.xyz/api/v1/relogin",
).strip()

logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"))
LOGGER = logging.getLogger("openai_login_worker")

_task_lock = threading.Lock()
_next_task_id = 0


def _issue_task_id() -> int:
    global _next_task_id
    with _task_lock:
        _next_task_id += 1
        return _next_task_id


def _jwt_payload(token: str) -> dict:
    try:
        encoded = token.split(".")[1]
        value = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))
        return value if isinstance(value, dict) else {}
    except (ValueError, TypeError, IndexError, json.JSONDecodeError):
        return {}


def _credential_payload(credentials: dict, extra: dict, email: str) -> dict | None:
    """Project the standard Codex OAuth result into the import credential."""
    access_token = str(credentials.get("access_token") or "")
    refresh_token = str(credentials.get("refresh_token") or "")
    id_token = str(credentials.get("id_token") or "")
    claims = _jwt_payload(id_token)
    audience = claims.get("aud")
    audiences = audience if isinstance(audience, list) else [audience]
    expires_at = claims.get("exp")
    if (
        not access_token
        or not refresh_token
        or not id_token
        or CODEX_CLIENT_ID not in audiences
        or str(claims.get("email") or "").lower() != email.lower()
        or not isinstance(expires_at, (int, float))
        or expires_at <= time.time()
    ):
        return None

    def first(*names: str) -> str:
        for source in (credentials, extra):
            for name in names:
                value = source.get(name)
                if isinstance(value, str) and value:
                    return value
        return ""

    account_id = first("chatgpt_account_id", "account_id")
    user_id = first("chatgpt_user_id", "user_id")
    return {
        "access_token": access_token,
        "refresh_token": refresh_token,
        "id_token": id_token,
        "email": email,
        "chatgpt_account_id": account_id,
        "chatgpt_user_id": user_id,
        "account_id": account_id,
        "user_id": user_id,
        "client_id": CODEX_CLIENT_ID,
        "expires_at": str(credentials.get("expires_at") or extra.get("expires_at") or ""),
        "plan_type": first("plan_type"),
    }


def _build_claim(task_id: int, email: str, password: str, mfa_secret: str) -> dict:
    claim = {
        "task_id": task_id,
        "account_id": task_id,
        "oauth_profile": "codex",
        "engine": "session_studio",
        "credential_mode": "password_totp",
        "login_email": email,
        "password": password,
        "totp_secret": mfa_secret,
        "relogin_endpoint": INITIAL_LOGIN_ENDPOINT,
        "relogin_headers": {
            "X-Session-Studio-Relogin": "1",
            "X-Session-Studio-Client": "{{uuid}}",
        },
    }
    return claim


class StreamingAPI:
    """Duck-typed WorkerAPI: capture progress/credentials instead of calling Sub2API."""

    def __init__(self, emit) -> None:
        self.config = SimpleNamespace(tosub2_root=TOSUB2_ROOT)
        self._emit = emit

    def progress(self, task_id: int, stage: str) -> None:
        self._emit(
            {
                "type": "progress",
                "payload": {
                    "stage": str(stage),
                    "time": datetime.now(timezone.utc).isoformat(),
                },
            }
        )

    def credentials(self, task_id: int, credentials: dict, extra: dict | None = None):
        self._credential = dict(credentials or {})
        self._extra = dict(extra or {})
        return {"status": "succeeded"}

    def private_protocol_diagnostics(self, stdout: str, stderr: str) -> None:
        # Deliberately dropped: raw protocol output can echo secrets.
        return None


class LoginHandler(BaseHTTPRequestHandler):
    server_version = "openai-login-worker/1.0"

    def log_message(self, fmt, *args):  # silence access log (no bodies/headers)
        pass

    def do_GET(self) -> None:
        if self.path != "/health":
            self._reject(404, "not_found")
            return
        body = json.dumps({"status": "ok"}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _reject(self, status: int, code: str) -> None:
        body = (json.dumps({"type": "result", "payload": {"error": {"code": code}}}) + "\n").encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/x-ndjson")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        if self.path not in ("/login", "/"):
            self._reject(404, "not_found")
            return
        if BEARER_TOKEN:
            auth = self.headers.get("Authorization", "")
            if auth != f"Bearer {BEARER_TOKEN}":
                self._reject(401, "unauthorized")
                return
        try:
            length = int(self.headers.get("Content-Length", "0") or 0)
        except ValueError:
            self._reject(400, "invalid_request")
            return
        if length <= 0 or length > MAX_BODY_BYTES:
            self._reject(400, "invalid_request")
            return
        raw = self.rfile.read(length)
        try:
            body = json.loads(raw)
        except ValueError:
            self._reject(400, "invalid_json")
            return
        if not isinstance(body, dict):
            self._reject(400, "invalid_json")
            return
        if body.get("action") != "start" or body.get("auth_mode") != "password_2fa":
            self._reject(400, "unsupported_action")
            return
        email = str(body.get("email") or "").strip()
        password = str(body.get("password") or "")
        mfa_secret = str(body.get("mfa_secret") or "").strip()
        proxy_url = str(body.get("proxy_url") or "").strip()
        if not email or "@" not in email or not password or not mfa_secret:
            self._reject(400, "invalid_request")
            return

        # Streamed NDJSON response; connection close terminates the body.
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.end_headers()

        def emit(event: dict) -> None:
            try:
                self.wfile.write((json.dumps(event) + "\n").encode())
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass

        task_id = _issue_task_id()
        api = StreamingAPI(emit)
        claim = _build_claim(task_id, email, password, mfa_secret)

        try:
            worker.process_password_claim(api, claim)
        except worker.WorkerError as exc:
            emit(
                {
                    "type": "result",
                    "payload": {"error": {"code": "login_failed", "message": str(exc)[:200]}},
                }
            )
            return
        except Exception:
            LOGGER.exception("login task=%s failed", task_id)
            emit(
                {
                    "type": "result",
                    "payload": {"error": {"code": "internal_error"}},
                }
            )
            return

        credential = getattr(api, "_credential", None)
        payload = _credential_payload(credential or {}, getattr(api, "_extra", {}), email)
        if payload:
            emit({"type": "result", "payload": {"credential": payload}})
        else:
            emit(
                {
                    "type": "result",
                    "payload": {"error": {"code": "no_credentials"}},
                }
            )

def main() -> int:
    LOGGER.info(
        "worker listening on 0.0.0.0:%s tosub2_root=%s auth=%s",
        PORT,
        TOSUB2_ROOT,
        "enabled" if BEARER_TOKEN else "disabled",
    )
    server = ThreadingHTTPServer(("0.0.0.0", PORT), LoginHandler)
    server.daemon_threads = True
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
