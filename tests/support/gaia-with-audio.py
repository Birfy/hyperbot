"""Run the GAIA browser harness with the reference run's local transcription provider."""

from email.parser import BytesParser
from email.policy import default
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
import secrets
import subprocess
import sys
import threading

from faster_whisper import WhisperModel
from faster_whisper.utils import download_model


MODEL_REVISION = "3d3d5dee26484f91867d81cb899cfcf72b96be6c"


def endpoint(model, token):
    class Transcriptions(BaseHTTPRequestHandler):
        def do_POST(self):
            if self.path != "/v1/audio/transcriptions" or not secrets.compare_digest(
                self.headers.get("Authorization", ""), f"Bearer {token}"
            ):
                return self.send_error(404)
            length = self.headers.get("Content-Length", "")
            if not length.isdecimal() or not 0 < int(length) <= 9 * 1024 * 1024:
                return self.send_error(413)
            header = f'Content-Type: {self.headers.get("Content-Type", "")}\r\n\r\n'.encode()
            message = BytesParser(policy=default).parsebytes(header + self.rfile.read(int(length)))
            upload = next((p for p in message.iter_parts()
                           if p.get_param("name", header="content-disposition") == "file"), None)
            if upload is None:
                return self.send_error(400)
            try:
                segments, _ = model.transcribe(io.BytesIO(upload.get_payload(decode=True)),
                                               beam_size=2, vad_filter=True)
                body = json.dumps({"text": " ".join(s.text.strip() for s in segments)}).encode()
            except Exception:
                return self.send_error(422)
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return Transcriptions


def main(command):
    model = WhisperModel(download_model("base.en", revision=MODEL_REVISION),
                         device="cpu", compute_type="int8", cpu_threads=4, num_workers=2)
    token = secrets.token_urlsafe(32)
    with ThreadingHTTPServer(("127.0.0.1", 0), endpoint(model, token)) as server:
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            env = dict(os.environ, AUDIO_API_KEY=token, AUDIO_TRANSCRIPTION_MODEL="whisper-1",
                       AUDIO_BASE_URL=f"http://127.0.0.1:{server.server_port}/v1")
            return subprocess.run(command, env=env).returncode
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
