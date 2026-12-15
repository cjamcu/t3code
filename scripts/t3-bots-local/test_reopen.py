import json, pathlib, plistlib, subprocess, tempfile, unittest
from unittest.mock import patch
import reopen

class Reopen(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = pathlib.Path(tmp.name)
        (self.root / "Contents").mkdir()
        (self.root / "Contents/Info.plist").write_bytes(plistlib.dumps(
            dict(CFBundleIdentifier="uk.cjam.t3bots", CFBundleVersion="3")))
        (self.root / "server-runtime.json").write_text(json.dumps(
            dict(startedAt="2026-01-01T00:00:00.000Z",pid=456,port=13773,serverVersion="v")))
        self.marker = dict(build="3",version="v",nonce="synthetic")
        self.descriptor = dict(environmentId="fixture",serverVersion="v")

    def attempt(self, window="123", parent="123", stamp=None, ready=True, start=1):
        def calls(command, *args):
            if command == "synthetic":
                if not window:
                    raise subprocess.CalledProcessError(1, command)
                return window
            return parent if command == "/bin/ps" else "456"
        def fetch(port,path):
            if not ready:
                raise ConnectionRefusedError()
            return json.dumps(self.descriptor if path.startswith("/.well-known") else stamp or self.marker)
        with patch("reopen.subprocess.run") as launch, patch("reopen.command",side_effect=calls), \
             patch("reopen.fetch",side_effect=fetch), patch("reopen.time.time",return_value=start), \
             patch("reopen.time.sleep"), patch("reopen.time.monotonic",side_effect=[0,1,2,3]), \
             patch("builtins.print") as out:
            try:
                reopen.reopen(self.root,self.root,"synthetic",self.marker,3)
            except SystemExit as exc:
                self.assertIn("apertura sin confirmar",str(exc))
                out.assert_not_called()
                return False
            finally:
                launch.assert_called_once()
            out.assert_called_once()
            return True

    def test_open_returns_zero_but_no_window(self):
        self.assertFalse(self.attempt(window=None))

    def test_wrong_process(self):
        self.assertFalse(self.attempt(parent="999"))

    def test_old_bundle_same_version(self):
        self.assertFalse(self.attempt(stamp={**self.marker,"nonce":"other"}))

    def test_old_runtime(self):
        self.assertFalse(self.attempt(start=2000000000))

    def test_server_not_ready(self):
        self.assertFalse(self.attempt(ready=False))

    def test_matching_window_and_backend(self):
        self.assertTrue(self.attempt())

    def test_fetch_uses_loopback_and_closes_connection(self):
        with patch("reopen.http.client.HTTPConnection") as connect:
            client = connect.return_value
            response = client.getresponse.return_value
            response.status = 200
            response.read.return_value = b'{"build":"3"}'
            self.assertEqual(reopen.fetch(13773, "/t3-bots-build.json"), b'{"build":"3"}')
            connect.assert_called_once_with("127.0.0.1", 13773, timeout=2)
            client.request.assert_called_once_with("GET", "/t3-bots-build.json", headers={"Cache-Control": "no-cache"})
            client.close.assert_called_once()

    def test_fetch_rejects_failed_response(self):
        with patch("reopen.http.client.HTTPConnection") as connect:
            client = connect.return_value
            client.getresponse.return_value.status = 503
            with self.assertRaises(reopen.NotReady):
                reopen.fetch(13773, "/.well-known/t3/environment")
            client.close.assert_called_once()
