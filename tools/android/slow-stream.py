# SPDX-License-Identifier: MIT OR Apache-2.0
"""Serve one synthetic fast-start MP4 to PlaybackStress on a disposable emulator.

Example fixture (use an isolated temporary directory):
  ffmpeg -f lavfi -i testsrc2=size=480x270:rate=15 -f lavfi -i anullsrc=r=48000:cl=stereo -c:a aac -t 740 -c:v libx264 -preset ultrafast -g 30 -b:v 380k -maxrate 450k -bufsize 760k -movflags +faststart fixture.mp4
  python slow-stream.py fixture.mp4 --live
  adb -s emulator-5554 reverse tcp:8765 tcp:8765
  adb -s emulator-5554 shell am instrument -w -e port 8765 -e seconds 360 io.torflix.app.test/io.torflix.app.PlaybackStress

For an eight-hour real-time soak use -e live true -e audio true -e seconds 28800.
When built with -Ptorflix.deviceTest=true, use io.torflix.app.devicetest.test/io.torflix.app.PlaybackStress.
"""

import argparse
import re
import subprocess
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class SlowStream(BaseHTTPRequestHandler):
    def live(self):
        # A separate clock per viewer. No saved multi-hour files or external sources.
        command = [
            "ffmpeg", "-nostdin", "-loglevel", "error", "-re", "-stream_loop", "-1",
            "-i", str(self.server.fixture), "-c", "copy", "-f", "mp4",
            "-movflags", "+frag_keyframe+empty_moov+default_base_moof", "pipe:1",
        ]
        with subprocess.Popen(command, stdout=subprocess.PIPE) as stream:
            try:
                self.send_response(200)
                self.send_header("Content-Type", "video/mp4")
                self.send_header("Connection", "close")
                self.end_headers()
                while chunk := stream.stdout.read(8192):
                    self.wfile.write(chunk)
            except ConnectionError:
                pass
            finally:
                stream.terminate()
                try:
                    stream.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    stream.kill()

    def do_GET(self):
        if self.path == "/live.mp4" and getattr(self.server, "live_enabled", False):
            return self.live()
        if self.path != "/fixture.mp4":
            return self.send_error(404)
        length = self.server.fixture.stat().st_size
        header = self.headers.get("Range")
        match = re.fullmatch(r"bytes=(\d+)-(\d*)", header or "")
        first = int(match[1]) if match else 0
        last = min(int(match[2]), length - 1) if match and match[2] else length - 1
        if (header and not match) or last < first:
            return self.send_error(416)
        self.send_response(206 if match else 200)
        if match:
            self.send_header("Content-Range", f"bytes {first}-{last}/{length}")
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Content-Length", str(last - first + 1))
        self.send_header("Accept-Ranges", "bytes")
        self.end_headers()
        self.log_message("serving bytes %d-%d", first, last)
        with self.server.fixture.open("rb") as video:
            video.seek(first)
            try:
                while video.tell() <= last:
                    pos = video.tell()
                    chunk = video.read(min(last - pos + 1, 8192))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    # Truncate the initial transfer. A resumed range can continue.
                    if first == 0 and video.tell() >= 1_351_680:
                        return
                    if pos // 2_000_000 != video.tell() // 2_000_000:
                        time.sleep(4)
                    time.sleep(0.20 if pos % 4_000_000 < 1_100_000 else 0.077)
            except ConnectionError:
                pass  # Seeking or closing the player cancels a transfer.


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixture", type=Path)
    parser.add_argument("--live", action="store_true", help="enable real-time looping via FFmpeg at /live.mp4")
    args = parser.parse_args()
    if not args.fixture.is_file():
        parser.error("Provide the path to a synthetic MP4.")
    with ThreadingHTTPServer(("127.0.0.1", 8765), SlowStream) as server:
        server.fixture = args.fixture.resolve()
        server.live_enabled = args.live
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
