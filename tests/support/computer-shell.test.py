from http.server import BaseHTTPRequestHandler, HTTPServer
import importlib.util
import os
from pathlib import Path
import sys
import tempfile
from threading import Thread
import unittest

path = Path(__file__).resolve().parents[2] / "packages/computer/runner/shell.py"
spec = importlib.util.spec_from_file_location("desktop_shell", path)
shell = importlib.util.module_from_spec(spec)
spec.loader.exec_module(shell)


@unittest.skipUnless(sys.platform == "linux", "The desktop runner executes in Linux")
class DesktopShellTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.cwd = Path(directory.name)
        self.cancel = self.cwd / "cancel"

    def run_command(self, command, seconds=5):
        return shell.run(command, self.cwd, self.cancel, seconds)

    def test_persistent_files_and_command_status(self):
        self.assertEqual(self.run_command("printf evidence > source.txt")["exitCode"], 0)
        receipt = self.run_command("cat source.txt; printf problem >&2; exit 7")
        self.assertEqual((receipt["stdout"], receipt["stderr"], receipt["exitCode"]), ("evidence", "problem", 7))

    def test_curl_reports_http_errors_without_mixing_metadata_into_the_body(self):
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(404)
                self.send_header("Content-Type", "text/plain")
                self.end_headers()
                self.wfile.write(b"missing")

            def log_message(self, *_):
                pass

        with HTTPServer(("127.0.0.1", 0), Handler) as server:
            thread = Thread(target=server.serve_forever)
            thread.start()
            try:
                url = f"http://127.0.0.1:{server.server_port}/absent"
                result = self.run_command(f"curl -s {url}")
                self.assertEqual(result["stdout"], "missing")
                self.assertIn("HTTP 404 text/plain", result["stderr"])
                custom = self.run_command(f"curl -s -w '%{{http_code}}' {url}")
                self.assertEqual(custom["stdout"], "missing404")
            finally:
                server.shutdown()
                thread.join()

    def test_output_limits_are_independent(self):
        receipt = self.run_command("head -c 100000 /dev/zero; echo done >&2")
        self.assertEqual(len(receipt["stdout"]), 8192)
        self.assertTrue(receipt["stdoutTruncated"])
        self.assertFalse(receipt["stderrTruncated"])
        self.assertEqual(receipt["stderr"], "done\n")

    def test_timeout_and_cancellation_stop_descendants(self):
        for command, status in [("sleep 30", "timed_out"), ("touch cancel; sleep 30", "cancelled")]:
            result = self.run_command("setsid sleep 300 & echo $! > pid; " + command, seconds=0.5)
            self.assertEqual(result["status"], status)
            pid = int((self.cwd / "pid").read_text())
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)


if __name__ == "__main__":
    unittest.main()
