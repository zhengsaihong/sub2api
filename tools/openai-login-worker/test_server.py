import base64
import json
import time
import unittest

import server


def _token(payload: dict) -> str:
    encoded = base64.urlsafe_b64encode(json.dumps(payload).encode()).rstrip(b"=").decode()
    return f"e30.{encoded}.test"


class CredentialPayloadTest(unittest.TestCase):
    def setUp(self) -> None:
        self.email = "user@example.invalid"
        self.credentials = {
            "access_token": "access",
            "refresh_token": "refresh",
            "id_token": _token({
                "email": self.email,
                "aud": [server.CODEX_CLIENT_ID],
                "exp": time.time() + 3600,
            }),
            "chatgpt_account_id": "workspace",
            "email": self.email,
        }
        self.extra = {
            "chatgpt_account_id": "workspace",
            "chatgpt_user_id": "user",
            "client_id": server.CODEX_CLIENT_ID,
        }

    def test_initial_login_uses_original_session_studio_protocol(self) -> None:
        claim = server._build_claim(7, self.email, "password", "totp")
        self.assertEqual(claim["oauth_profile"], "codex")
        self.assertEqual(claim["engine"], "session_studio")
        self.assertEqual(claim["relogin_endpoint"], server.INITIAL_LOGIN_ENDPOINT)
        self.assertEqual(claim["relogin_headers"]["X-Session-Studio-Relogin"], "1")
        self.assertEqual(claim["relogin_headers"]["X-Session-Studio-Client"], "{{uuid}}")
        self.assertNotIn("proxy_url", claim)

    def test_projects_codex_identity_and_tokens(self) -> None:
        payload = server._credential_payload(self.credentials, self.extra, self.email)
        self.assertIsNotNone(payload)
        self.assertEqual(payload["email"], self.email)
        self.assertEqual(payload["chatgpt_account_id"], "workspace")
        self.assertEqual(payload["chatgpt_user_id"], "user")
        self.assertEqual(payload["client_id"], server.CODEX_CLIENT_ID)
        self.assertEqual(payload["access_token"], "access")
        self.assertEqual(payload["refresh_token"], "refresh")

    def test_rejects_wrong_client(self) -> None:
        self.credentials["id_token"] = _token({
            "email": self.email,
            "aud": ["another-client"],
            "exp": time.time() + 3600,
        })
        self.assertIsNone(server._credential_payload(self.credentials, self.extra, self.email))

    def test_rejects_wrong_or_expired_identity(self) -> None:
        self.assertIsNone(
            server._credential_payload(self.credentials, self.extra, "other@example.invalid")
        )
        self.credentials["id_token"] = _token({
            "email": self.email,
            "aud": [server.CODEX_CLIENT_ID],
            "exp": time.time() - 1,
        })
        self.assertIsNone(server._credential_payload(self.credentials, self.extra, self.email))


if __name__ == "__main__":
    unittest.main()
