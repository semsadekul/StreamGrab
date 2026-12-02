"""End-to-end tests for the native host: run with  python -m unittest host/test_host.py

Starts the real host process, talks the native messaging protocol to it, and serves
media from a local HTTP server that supports Range requests. Needs ffmpeg on PATH
for the HLS/mux/MP3 cases (they are skipped otherwise).
"""

import hashlib
import http.server
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

HOST = Path(__file__).with_name('streamgrab_host.py')
FFMPEG = shutil.which('ffmpeg')


class RangeHandler(http.server.SimpleHTTPRequestHandler):
    seen_headers = []

    def log_message(self, *args):
        pass

    def send_head(self):
        RangeHandler.seen_headers.append(dict(self.headers))
        path = self.translate_path(self.path)
        m = re.match(r'bytes=(\d+)-(\d+)', self.headers.get('Range', ''))
        if not m or not os.path.isfile(path):
            return super().send_head()
        size = os.path.getsize(path)
        start, end = int(m.group(1)), min(int(m.group(2)), size - 1)
        f = open(path, 'rb')
        f.seek(start)
        self.send_response(206)
        self.send_header('Content-Type', 'application/octet-stream')
        self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
        self.send_header('Content-Length', str(end - start + 1))
        self.end_headers()
        self._remaining = end - start + 1
        return f

    def copyfile(self, source, outputfile):
        remaining = getattr(self, '_remaining', None)
        if remaining is None:
            return super().copyfile(source, outputfile)
        outputfile.write(source.read(remaining))


class HostTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix='sg_host_test_'))
        cls.media = cls.tmp / 'media'
        cls.out = cls.tmp / 'out'
        cls.appdata = cls.tmp / 'appdata'
        for d in (cls.media, cls.out, cls.appdata / 'StreamGrab'):
            d.mkdir(parents=True)
        (cls.appdata / 'StreamGrab' / 'host_config.json').write_text(json.dumps({'default_dir': str(cls.out)}))

        cls.big = cls.media / 'big.bin'
        cls.big.write_bytes(os.urandom(29 * 1024 * 1024 + 123))  # 4 ranges, uneven tail

        if FFMPEG:
            def ff(*args):
                subprocess.run([FFMPEG, '-v', 'error', '-y', *args], check=True, cwd=cls.media)
            src = ['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25',
                   '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', '6']
            ff(*src, '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-c:a', 'aac',
               '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0', 'index.m3u8')
            ff(*src[:4], '-t', '6', '-c:v', 'libx264', '-preset', 'ultrafast', 'video_only.mp4')
            ff('-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', '6', '-c:a', 'aac', 'audio_only.m4a')

        handler = lambda *a, **kw: RangeHandler(*a, directory=str(cls.media), **kw)
        cls.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
        cls.base = f'http://127.0.0.1:{cls.server.server_port}'
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        env = {**os.environ, 'LOCALAPPDATA': str(self.appdata)}
        self.proc = subprocess.Popen([sys.executable, str(HOST)], stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, env=env)

    def tearDown(self):
        self.proc.stdin.close()
        self.proc.wait(timeout=30)
        self.proc.stdout.close()

    def send(self, msg):
        data = json.dumps(msg).encode()
        self.proc.stdin.write(struct.pack('<I', len(data)) + data)
        self.proc.stdin.flush()

    def recv(self):
        raw = self.proc.stdout.read(4)
        self.assertEqual(len(raw), 4, 'host closed stdout')
        return json.loads(self.proc.stdout.read(struct.unpack('<I', raw)[0]))

    def run_job(self, **job):
        job = {'jobId': 'j1', 'type': 'direct', 'mode': 'video', **job}
        self.send({'type': 'start', 'job': job})
        progress = []
        while True:
            msg = self.recv()
            if msg['type'] == 'progress':
                progress.append(msg['progress'])
                continue
            return msg, progress

    def probe(self, path):
        out = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'stream=codec_type,codec_name',
                              '-of', 'csv=p=0', str(path)], capture_output=True, text=True, check=True)
        return sorted(out.stdout.split())

    def test_hello(self):
        self.send({'type': 'hello'})
        msg = self.recv()
        self.assertEqual(msg['type'], 'hello')
        self.assertEqual(Path(msg['defaultDir']), self.out)

    def test_direct_multi_connection_download_is_byte_exact(self):
        msg, progress = self.run_job(url=f'{self.base}/big.bin', relPath='StreamGrab/big.bin',
                                     headers={'Referer': 'https://example.com/', 'Cookie': 'a=1',
                                              'Bad': 'dropped', 'X-Evil': 'a\r\nInjected: 1'})
        self.assertEqual(msg['type'], 'complete', msg)
        saved = Path(msg['path'])
        self.assertEqual(saved, self.out / 'StreamGrab' / 'big.bin')
        self.assertEqual(hashlib.sha256(saved.read_bytes()).digest(),
                         hashlib.sha256(self.big.read_bytes()).digest())
        self.assertEqual(progress, sorted(progress), 'progress went backwards')
        sent = RangeHandler.seen_headers[-1]
        self.assertEqual(sent.get('Referer'), 'https://example.com/')
        self.assertEqual(sent.get('Cookie'), 'a=1')
        self.assertNotIn('Bad', sent)
        self.assertNotIn('Injected', sent)

    def test_existing_file_gets_unique_name(self):
        (self.out / 'dup.bin').write_bytes(b'old')
        msg, _ = self.run_job(url=f'{self.base}/big.bin', relPath='dup.bin')
        self.assertEqual(Path(msg['path']).name, 'dup (1).bin')
        self.assertEqual((self.out / 'dup.bin').read_bytes(), b'old')

    def test_rejects_path_escape_and_bad_urls(self):
        for job in ({'url': f'{self.base}/big.bin', 'relPath': '../evil.bin'},
                    {'url': f'{self.base}/big.bin', 'relPath': 'x.bin', 'outputDir': str(self.tmp)},
                    {'url': 'file:///C:/Windows/win.ini', 'relPath': 'x.bin'}):
            msg, _ = self.run_job(**job)
            self.assertEqual(msg['type'], 'error', job)
        self.assertFalse((self.tmp / 'evil.bin').exists())

    def test_http_error_is_reported(self):
        msg, _ = self.run_job(url=f'{self.base}/missing.bin', relPath='missing.bin')
        self.assertEqual(msg['type'], 'error')
        self.assertIn('404', msg['error'])

    @unittest.skipUnless(FFMPEG, 'ffmpeg not installed')
    def test_hls_to_mp4(self):
        msg, _ = self.run_job(type='hls', url=f'{self.base}/index.m3u8', relPath='hls.mp4')
        self.assertEqual(msg['type'], 'complete', msg)
        self.assertEqual(self.probe(msg['path']), ['aac,audio', 'h264,video'])

    @unittest.skipUnless(FFMPEG, 'ffmpeg not installed')
    def test_separate_video_and_audio_are_merged(self):
        msg, _ = self.run_job(url=f'{self.base}/video_only.mp4', audioUrl=f'{self.base}/audio_only.m4a',
                              relPath='merged.mp4')
        self.assertEqual(msg['type'], 'complete', msg)
        self.assertEqual(self.probe(msg['path']), ['aac,audio', 'h264,video'])
        self.assertEqual([p.name for p in self.out.iterdir() if p.name.startswith('.streamgrab_')], [])

    @unittest.skipUnless(FFMPEG, 'ffmpeg not installed')
    def test_audio_mode_produces_real_mp3(self):
        msg, _ = self.run_job(type='hls', mode='audio_mp3', url=f'{self.base}/index.m3u8', relPath='song.mp3')
        self.assertEqual(msg['type'], 'complete', msg)
        self.assertEqual(self.probe(msg['path']), ['mp3,audio'])

    def test_cancel_stops_and_cleans_up(self):
        self.send({'type': 'start', 'job': {'jobId': 'c1', 'type': 'direct', 'mode': 'video',
                                            'url': f'{self.base}/big.bin', 'relPath': 'cancel.bin',
                                            'connections': 1}})
        self.send({'type': 'cancel', 'jobId': 'c1'})
        while (msg := self.recv())['type'] == 'progress':
            pass
        if msg['type'] == 'complete':
            self.skipTest('download finished before the cancel arrived')
        self.assertEqual(msg['error'], 'Download cancelled')
        self.assertFalse((self.out / 'cancel.bin').exists())
        self.assertFalse((self.out / 'cancel.sgpart.bin').exists())


if __name__ == '__main__':
    unittest.main()
