"""Exercise the native commands with a disposable HOME and loopback Sky Auth."""

import base64
import hashlib
import json
import os
import pty
import selectors
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import closing
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlsplit

BINARY = Path(sys.argv.pop(1)).resolve()
RESOURCE = "https://devspace.example/mcp"
LEGACY = "fixture-old-owner"
ACCESS = "fixture-access"
REFRESH = "fixture-refresh"


def private(path):
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    return json.loads(path.read_text())


class Issuer(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, body, status=200):
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def do_GET(self):
        self.server.requests.append(self.path)
        if self.path != "/.well-known/oauth-authorization-server":
            return self.reply({}, 404)
        base = self.server.origin
        self.reply(
            {
                "issuer": base,
                "authorization_endpoint": base + "/authorize",
                "authorization_response_iss_parameter_supported": True,
                "registration_endpoint": base + "/register",
                "token_endpoint": self.server.token_endpoint,
            }
        )

    def do_POST(self):
        self.server.requests.append(self.path)
        body = self.rfile.read(int(self.headers["Content-Length"])).decode()
        self.server.posts.append((str(self.headers), body))
        if self.path == "/register":
            self.server.registration = json.loads(body)
            self.reply(dict(self.server.registration, client_id="fixture-client"), 201)
        elif self.path == "/token":
            self.server.exchange = parse_qs(body)
            if self.server.fail:
                return self.reply({"message": ACCESS}, 400)
            self.reply(
                {
                    "access_token": ACCESS,
                    "refresh_token": REFRESH,
                    "token_type": "Bearer",
                    "expires_in": 3600,
                    "scope": "devspace",
                }
            )
        else:
            self.reply({}, 404)


class Commands(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.config = self.home / ".devspace/config.json"
        self.auth = self.config.with_name("auth.json")
        self.env = {
            "HOME": str(self.home),
            "PATH": "/usr/bin:/bin",
            "DEVSPACE_AUTH_ISSUER": "http://127.0.0.1:1",
            "DEVSPACE_OAUTH_OWNER_TOKEN": LEGACY,
        }

    def cli(self, *args, stdin="", error=None):
        result = subprocess.run(
            [BINARY, *args],
            check=False,
            input=stdin,
            text=True,
            capture_output=True,
            cwd=self.home,
            env=self.env,
            timeout=12,
        )
        self.assertNotIn(LEGACY, result.stdout + result.stderr)
        self.assertEqual(result.returncode, 1 if error else 0, result.stderr)
        if error:
            self.assertEqual(result.stdout, "")
            self.assertIn(error, result.stderr)
        elif args[0] != "init":
            self.assertEqual(result.stderr, "")
        return result.stdout

    def test_dispatch(self):
        version = self.cli("--version")
        self.assertRegex(version, r"^devspace [^ ]+\n$")
        self.assertIn(version.split()[1], self.cli("doctor"))
        self.assertIn("devspace", self.cli("--help"))
        self.assertEqual(self.cli("--help"), self.cli("help"))
        self.assertEqual(self.cli("-V"), version)
        self.assertEqual(self.cli("-h"), self.cli("help"))
        for command in ["node", "gateway", "unknown"]:
            self.cli(command, error="Usage:")
        self.cli(error="devspace init")
        self.cli("start", error="devspace init")
        self.cli("serve", error="devspace init")
        self.assertFalse(self.config.exists())

    def test_interactive_first_run(self):
        # A bad environment override stops the server after setup, before binding.
        self.env["PORT"] = "invalid"
        master, slave = pty.openpty()
        try:
            os.write(master, b"~\n9191\nhttps://devspace.example\n")
            result = subprocess.run(
                [BINARY],
                stdin=slave,
                stdout=slave,
                stderr=subprocess.PIPE,
                text=True,
                cwd=self.home,
                env=self.env,
                check=False,
                timeout=12,
            )
        finally:
            os.close(slave)
            os.close(master)
        self.assertEqual(result.returncode, 1)
        self.assertIn("DevSpace setup", result.stderr)
        self.assertIn("Invalid PORT", result.stderr)
        self.assertEqual(private(self.config)["port"], 9191)
        self.assertFalse(self.auth.exists())

    def test_empty_roots_need_setup(self):
        self.config.parent.mkdir()
        for key in ["allowedRoots", "roots"]:
            with self.subTest(key=key):
                self.config.write_text(json.dumps({key: []}))
                self.cli("serve", error="devspace init")
                self.cli("init", stdin="~\n\nhttps://devspace.example\n")
                data = private(self.config)
                self.assertEqual(data["allowedRoots"], [str(self.home)])
                self.assertNotIn("roots", data)
                malformed = json.dumps({key: "invalid"})
                self.config.write_text(malformed)
                self.cli("init", error="Expected an array")
                self.assertEqual(self.config.read_text(), malformed)

    def test_environment_roots(self):
        policy = [{"path": str(self.home), "access": "read-only"}]
        self.env["DEVSPACE_ROOTS"] = json.dumps(policy)
        self.cli("init", stdin="9191\nhttps://devspace.example\n")
        data = private(self.config)
        self.assertNotIn("allowedRoots", data)
        self.assertNotIn("roots", data)
        self.assertEqual(data["port"], 9191)
        self.assertIn("Root policy:", self.cli("doctor"))
        self.env["DEVSPACE_ALLOWED_ROOTS"] = str(self.home)
        self.cli("init", "--force", error="Cannot mix")
        self.assertEqual(private(self.config), data)
        del self.env["DEVSPACE_ROOTS"]
        self.cli("init", "--force", stdin="\n\n")
        self.assertEqual(private(self.config), data)

    def test_empty_list_beside_configured_roots(self):
        self.config.parent.mkdir()
        policy = [{"path": str(self.home), "access": "read-only"}]
        for key, roots, empty in [
            ("roots", policy, "allowedRoots"),
            ("allowedRoots", [str(self.home)], "roots"),
        ]:
            with self.subTest(key=key):
                data = {key: roots, "custom": True}
                self.config.write_text(json.dumps({**data, empty: []}))
                self.cli("init")
                self.assertEqual(private(self.config), data)
                self.assertNotIn("cannot mix", self.cli("doctor"))
        mixed = {"roots": policy, "allowedRoots": [str(self.home)]}
        self.config.write_text(json.dumps(mixed))
        self.cli("init", error="Cannot mix")
        self.assertEqual(private(self.config), mixed)

    def test_invalid_host_does_not_replace_config(self):
        self.config.parent.mkdir()
        original = '{"host": 42}'
        self.config.write_text(original)
        self.cli("init", "--force", stdin="\n\nhttps://devspace.example\n", error="Invalid host")
        self.assertEqual(self.config.read_text(), original)

    def test_setup(self):
        self.assertEqual(json.loads(self.cli("config")), {})
        self.cli("init", error="cancelled")
        self.cli("init", stdin=", ,\n", error="project root")
        self.cli("init", stdin="\n65536\n", error="port")
        self.cli("init", stdin="\n\n" + RESOURCE + "\n", error="without")
        self.assertFalse(self.config.exists())
        self.cli("init", stdin="~, ./project,\n\nhttps://devspace.example/?ignored=1#fragment\n")
        data = private(self.config)
        self.assertEqual(
            data,
            {
                "host": "127.0.0.1",
                "port": 7676,
                "allowedRoots": [str(self.home), str(self.home / "project")],
                "publicBaseUrl": "https://devspace.example",
            },
        )
        self.assertFalse(self.auth.exists())
        self.assertIn("already configured", self.cli("init"))
        self.auth.write_text(LEGACY)
        del data["allowedRoots"]
        data.update(
            roots=[{"path": str(self.home), "access": "read-only"}],
            custom=True,
            ownerToken=LEGACY,
            oauth={"ownerToken": LEGACY},
            shell={"environment": {"PRIVATE": LEGACY}},
        )
        self.config.write_text(json.dumps(data))
        self.config.chmod(0o644)
        self.cli("init", "--force", stdin="9191\n\n")
        self.assertEqual(private(self.config), dict(data, port=9191))
        self.assertEqual(self.auth.read_text(), LEGACY)
        self.assertTrue(json.loads(self.cli("config", "get"))["custom"])
        for bad in ["file:///tmp", "https://user:pass@example.org", RESOURCE]:
            self.cli("config", "set", "publicBaseUrl", bad, error="origin")
        for clear in ["none", "null"]:
            self.cli("config", "set", "publicBaseUrl", clear)
            self.assertIsNone(private(self.config)["publicBaseUrl"])
        self.assertTrue(private(self.config)["custom"])
        self.config.write_text("invalid")
        self.cli("config", "set", "publicBaseUrl", "none", error="parse")
        self.assertEqual(self.config.read_text(), "invalid")
        self.assertRegex(self.cli("doctor"), r"Config status: .*line 1 column")

    def test_existing_config_link(self):
        self.config.parent.mkdir()
        target = self.home / "shared.json"
        target.write_text(json.dumps({"allowedRoots": [str(self.home)]}))
        self.config.symlink_to("../shared.json")
        self.assertIn("allowedRoots", json.loads(self.cli("config", "get")))
        self.cli("config", "set", "publicBaseUrl", "https://devspace.example")
        self.assertIn("already configured", self.cli("init"))
        self.assertTrue(self.config.is_symlink())
        self.assertEqual(private(target)["publicBaseUrl"], "https://devspace.example")

    def test_missing_config_link_target(self):
        self.config.parent.mkdir()
        self.config.symlink_to("../shared.json")
        target = self.home / "shared.json"
        self.assertEqual(json.loads(self.cli("config", "get")), {})
        self.assertFalse(target.exists())
        self.cli("config", "set", "publicBaseUrl", "https://devspace.example")
        self.assertEqual(private(target)["publicBaseUrl"], "https://devspace.example")
        target.unlink()
        self.cli("init", stdin="~\n\nhttps://devspace.example\n")
        self.assertTrue(self.config.is_symlink())
        self.assertEqual(private(target)["allowedRoots"], [str(self.home)])
        target.unlink()
        target.symlink_to(self.config)
        self.cli("init", error="regular file")
        self.assertTrue(target.is_symlink() and self.config.is_symlink())

    def test_repair_legacy_origin(self):
        self.config.parent.mkdir()
        self.config.write_text(json.dumps({"publicBaseUrl": RESOURCE}))
        self.cli("init", "--force", stdin="\n\nhttps://devspace.example\n")
        self.assertEqual(private(self.config)["publicBaseUrl"], "https://devspace.example")

    def test_finish_partial_setup(self):
        self.cli("config", "set", "publicBaseUrl", "https://devspace.example")
        self.cli("init", stdin="~\n\n\n")
        self.assertEqual(private(self.config)["allowedRoots"], [str(self.home)])

    def test_doctor(self):
        self.env.update(
            PORT="9191",
            DEVSPACE_CONFIG_DIR="~/settings",
            DEVSPACE_STATE_DIR="~/state",
            DISABLED_CAPABILITIES="sky-cua",
        )
        self.cli("config", "set", "publicBaseUrl", "https://devspace.example/")
        self.assertTrue((self.home / "settings/config.json").is_file())
        output = self.cli("doctor")
        for item in [
            "Executor PATH:",
            "user_systemd=",
            "Git: git version",
            "SQLite:",
            "native",
            "9191/mcp",
            RESOURCE,
            "sky-cua: disabled",
            "Workspace sessions: 0 active, 0 closed",
            "Terminals:",
            "Maintenance:",
        ]:
            self.assertIn(item, output)
        self.assertFalse((self.home / "state").exists())
        self.assertFalse(self.config.exists())
        state = self.home / "state"
        state.mkdir()
        with closing(sqlite3.connect(state / "devspace.sqlite")) as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE workspace_sessions(status TEXT);
                INSERT INTO workspace_sessions VALUES ('active'), ('closed'), ('closed');
            """)
            self.assertIn("Workspace sessions: 1 active, 2 closed", self.cli("doctor"))

    def test_missing_shell(self):
        self.env["DEVSPACE_SHELL_PATH"] = str(self.home / "missing")
        self.assertRegex(self.cli("doctor"), r"Shell capability probe: .*os error 2")

    def test_persisted_settings(self):
        self.config.parent.mkdir()
        self.config.write_text(
            json.dumps({"stateDir": "~/saved", "publicBaseUrl": "https://devspace.example"})
        )
        result = json.loads(self.cli("auth", "mint-key", "--json"))
        self.assertEqual(result["resource"], RESOURCE)
        self.assertAlmostEqual(result["expires_at"], time.time() + 31536000, delta=5)
        self.assertTrue((self.home / "saved/devspace.sqlite").is_file())
        self.env["DEVSPACE_STATE_DIR"] = "different"
        self.assertIn("No static", self.cli("auth", "list-keys"))
        self.assertIn(result["key_id"], self.cli("auth", "list-keys", "--state-dir", "~/saved"))

    def test_static_keys(self):
        self.env.update(
            DEVSPACE_OAUTH_SCOPES="devspace,extra",
            DEVSPACE_STATE_DIR="state",
            DEVSPACE_PUBLIC_BASE_URL="https://devspace.example",
            DEVSPACE_WIDGETS="workspace",
        )
        for flag, msg in [("--ttl", "positive"), ("--scope", "Invalid scope")]:
            self.cli("auth", "mint-key", flag, "0", error=msg)
        self.cli("auth", "list-keys", "--state-dir", error="Missing value")
        self.cli("auth", "revoke-key", error="required")
        self.assertFalse((self.home / "state").exists())
        args = [
            "auth",
            "mint-key",
            "--json",
            "--key-id",
            "test",
            "--ttl",
            "60",
            "--scope",
            "devspace",
            "--scope",
            "extra",
        ]
        result = json.loads(self.cli(*args))
        self.assertEqual(result["resource"], RESOURCE)
        self.assertEqual(result["scopes"], ["devspace", "extra"])
        self.assertAlmostEqual(result["expires_at"], time.time() + 60, delta=5)
        self.assertTrue(result["raw_key"].startswith("obsk_"))
        self.cli(*args, error="UNIQUE")
        self.assertIn("No static", self.cli("auth", "list-keys", "--state-dir", "other"))
        listing = self.cli("auth", "list-keys")
        self.assertIn("test  scopes=devspace,extra", listing)
        self.assertNotIn(result["raw_key"], listing)
        db = sqlite3.connect(self.home / "state/devspace.sqlite")
        self.addCleanup(db.close)
        db.execute("UPDATE api_keys SET expires_at=1")
        db.commit()
        self.assertIn("[EXPIRED]", self.cli("auth", "list-keys"))
        revoke = ["auth", "revoke-key", "--key-id", "test"]
        self.assertIn("Revoked", self.cli(*revoke))
        self.assertIn("No key", self.cli(*revoke))
        self.assertIn("No static", self.cli("auth", "list-keys"))
        self.assertIn("shown again", self.cli("auth", "mint-key"))

    def issuer(self):
        server = HTTPServer(("127.0.0.1", 0), Issuer)
        server.origin = f"http://127.0.0.1:{server.server_port}"
        server.token_endpoint = server.origin + "/token"
        server.posts, server.requests, server.fail = [], [], False
        thread = threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.env.update(
            DEVSPACE_AUTH_ISSUER=server.origin, DEVSPACE_PUBLIC_BASE_URL="https://devspace.example"
        )
        return server

    def test_before_consent(self):
        server = self.issuer()
        self.assertIn("--hermes-home", self.cli("auth", "mint", "--help"))
        self.cli("auth", "nope", "--help", error="Usage")
        mint = ["auth", "mint", "--output", "bundle"]
        self.cli(*mint, "--hermes-home", ".", error="exactly one")
        self.cli(*mint, "--output", "other", error="Duplicate")
        self.cli(*mint, "--owner-token", LEGACY, error="browser")
        self.cli(*mint, "--url", "http://insecure.example", error="HTTPS")
        self.cli(*mint, "--url", "https://user:pass@devspace.example", error="credentials")
        hermes = ["auth", "mint", "--hermes-home", "."]
        config = self.home / "config.yaml"
        config.write_text("mcp_servers: {devspace: {oauth: {client_id: existing}}}")
        self.cli(*hermes, error="oauth.client_id")
        config.write_text("bad: [")
        self.cli(*hermes, error="Cannot parse")
        config.unlink()
        tokens = self.home / "mcp-tokens"
        tokens.mkdir()
        (tokens / "devspace.json").write_text("previous")
        (tokens / "devspace.client.json").mkdir()
        self.cli(*hermes, error="regular file")
        self.assertEqual((tokens / "devspace.json").read_text(), "previous")
        self.assertEqual(server.requests, [])
        server.token_endpoint = "https://other.example/token"
        self.cli(*mint, error="Sky Auth origin")
        self.assertEqual(server.requests, ["/.well-known/oauth-authorization-server"])

    def approve(self, server, *args, problem=None):
        with subprocess.Popen(
            [BINARY, "auth", "mint", *args],
            cwd=self.home,
            env=self.env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        ) as process:
            try:
                with selectors.DefaultSelector() as selector:
                    selector.register(process.stderr, selectors.EVENT_READ)
                    self.assertTrue(selector.select(8))
                    message = process.stderr.readline()
                    self.assertIn("Sky Auth link", message)
                    link = process.stderr.readline().strip()
                self.assertTrue(link.startswith(server.origin + "/authorize?"))
                params = parse_qs(urlsplit(link).query)
                self.assertEqual(params["resource"], [RESOURCE])
                self.assertEqual(params["scope"], ["devspace"])
                self.assertEqual(params["code_challenge_method"], ["S256"])
                self.assertEqual(params["redirect_uri"], server.registration["redirect_uris"])
                self.assertEqual(server.registration["token_endpoint_auth_method"], "none")
                callback = urlsplit(params["redirect_uri"][0])
                self.assertEqual((callback.hostname, callback.path), ("127.0.0.1", "/callback"))
                query = {"state": params["state"][0], "iss": server.origin, "code": "fixture-code"}
                if problem in ("state", "iss"):
                    query[problem] = "wrong"
                if problem == "declined":
                    query["error"] = "access_denied"
                with closing(HTTPConnection("127.0.0.1", callback.port, timeout=5)) as conn:
                    conn.request("GET", "/callback?" + urlencode(query))
                    self.assertEqual(conn.getresponse().status, 200)
                stdout, stderr = process.communicate(timeout=8)
            finally:
                if process.poll() is None:
                    process.kill()
            self.assertEqual(process.returncode, 1 if problem else 0, stderr)
            for secret in [LEGACY, ACCESS, REFRESH, "fixture-code"]:
                self.assertNotIn(secret, stdout + stderr + link)
            self.assertNotIn(LEGACY, str(server.posts) + link)
            if problem:
                self.assertEqual(stdout, "")
                self.assertIn(problem, stderr)
                return
            self.assertEqual(stderr, "")
            self.assertIn("Minted", stdout)
            form = server.exchange
            self.assertEqual(form["resource"], [RESOURCE])
            self.assertEqual(form["redirect_uri"], params["redirect_uri"])
            verifier = form["code_verifier"][0]
            challenge = (
                base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
                .decode()
                .rstrip("=")
            )
            self.assertEqual(params["code_challenge"], [challenge])

    def test_saved_origin_with_query(self):
        server = self.issuer()
        del self.env["DEVSPACE_PUBLIC_BASE_URL"]
        self.config.parent.mkdir()
        url = "https://devspace.example/?ignored=1#fragment"
        self.config.write_text(json.dumps({"publicBaseUrl": url}))
        self.approve(server, "--output", "bundle")
        self.assertEqual(private(self.home / "bundle")["resource"], RESOURCE)
        self.assertNotIn("ignored", str(server.posts))
        self.assertEqual(json.loads(self.config.read_text())["publicBaseUrl"], url)
        self.env["DEVSPACE_PUBLIC_BASE_URL"] = "https://user:pass@devspace.example/?ignored"
        self.cli("auth", "mint", "--output", "bundle", error="credentials")

    def test_browser_consent(self):
        server = self.issuer()
        self.auth.parent.mkdir()
        self.auth.write_text(LEGACY)
        self.approve(server, "--url", "https://devspace.example/prefix/", "--output", "~/bundle")
        bundle = private(self.home / "bundle")
        self.assertEqual(bundle["tokens"]["access_token"], ACCESS)
        self.assertEqual(bundle["resource"], RESOURCE)
        self.assertEqual(bundle["client"]["client_name"], "Hermes Agent")
        self.assertIn("minted_at", bundle)
        path = self.home / "saved-tokens"
        path.mkdir()
        (self.home / "mcp-tokens").symlink_to(path)
        (path / "café_x.json").write_text("old")
        self.approve(
            server, "--hermes-home", ".", "--server-name", ".café/x.", "--client-name", "Example"
        )
        tokens = private(path / "café_x.json")
        self.assertEqual(tokens["refresh_token"], REFRESH)
        self.assertAlmostEqual(tokens["expires_at"], time.time() + 3600, delta=5)
        self.assertEqual(private(path / "café_x.client.json")["client_name"], "Example")
        self.assertEqual(private(path / "café_x.meta.json")["issuer"], server.origin)
        self.assertEqual(len(list(path.iterdir())), 3)
        self.assertEqual(self.auth.read_text(), LEGACY)

    def test_rejects_bad_callback_or_token(self):
        server = self.issuer()
        path = self.home / "bundle"
        path.write_text("previous")
        for problem in ("state", "iss", "declined"):
            self.approve(server, "--output", path, problem=problem)
        self.assertNotIn("/token", server.requests)
        server.fail = True
        self.approve(server, "--output", path, problem="HTTP 400")
        self.assertEqual(path.read_text(), "previous")


if __name__ == "__main__":
    unittest.main(verbosity=2)
