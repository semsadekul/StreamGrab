#!/usr/bin/env python3
"""StreamGrab native messaging host: the local download engine.

The extension finds streams (with the browser's own headers and cookies) and decides
what to download; this process does the heavy work outside the browser:
multi-connection ranged downloads, ffmpeg muxing/transcoding, and writing straight
to disk with no size limit. Standard library only, plus an ffmpeg binary.

Protocol: Chrome native messaging (uint32 little-endian length + UTF-8 JSON on stdio).
stdout carries protocol frames only; never print() in this file.
"""

import json
import os
import re
import shutil
import struct
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request
from collections import deque
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

VERSION = '1.0.0'
CHUNK_BYTES = 8 * 1024 * 1024  # googlevideo throttles ranges over ~10 MB, so stay below
CONNECTIONS = 8
READ_BYTES = 256 * 1024
RETRIES = 4
PROGRESS_INTERVAL_S = 0.4
NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)

APP_DIR = Path(os.environ.get('LOCALAPPDATA') or Path.home()) / 'StreamGrab'
CONFIG_PATH = APP_DIR / 'host_config.json'
LOG_PATH = APP_DIR / 'host.log'

JOB_TYPES = {'hls', 'dash', 'direct'}
MODES = {'video', 'audio_mp3'}
REPLAY_HEADERS = {'referer', 'origin', 'cookie', 'user-agent', 'authorization', 'accept-language'}
# Remote inputs may only use network protocols: blocks playlists that point at file:// etc.
REMOTE_PROTOCOLS = 'http,https,tls,tcp,crypto,httpproxy'
JOB_ID_RE = re.compile(r'^[\w-]{1,64}$')
BAD_NAME_CHARS = re.compile(r'[<>:"|?*\x00-\x1f]')


class Cancelled(Exception):
    pass


# --- Native messaging I/O ---------------------------------------------------

_send_lock = threading.Lock()


def send(msg):
    data = json.dumps(msg).encode('utf-8')
    with _send_lock:
        sys.stdout.buffer.write(struct.pack('<I', len(data)) + data)
        sys.stdout.buffer.flush()


def read_message(stream=None):
    stream = stream or sys.stdin.buffer
    raw = stream.read(4)
    if len(raw) < 4:
        return None
    (length,) = struct.unpack('<I', raw)
    body = stream.read(length)
    if len(body) < length:
        return None
    return json.loads(body.decode('utf-8'))


def log(text):
    try:
        APP_DIR.mkdir(parents=True, exist_ok=True)
        with open(LOG_PATH, 'a', encoding='utf-8') as f:
            f.write(f'{time.strftime("%Y-%m-%d %H:%M:%S")} {text}\n')
    except OSError:
        pass


# --- Config and path safety -------------------------------------------------

def load_config():
    try:
        return json.loads(CONFIG_PATH.read_text(encoding='utf-8-sig'))  # tolerate a BOM from hand edits
    except (OSError, ValueError):
        return {}


def default_root():
    # shortcut: assumes the standard Downloads location; set "default_dir" in host_config.json if moved
    configured = load_config().get('default_dir')
    return Path(configured) if configured else Path.home() / 'Downloads'


def allowed_roots():
    roots = [default_root()] + [Path(p) for p in load_config().get('allowed_dirs', [])]
    return [r.resolve() for r in roots]


def ffmpeg_path():
    return load_config().get('ffmpeg') or shutil.which('ffmpeg')


def is_within(path, root):
    return path == root or root in path.parents


def resolve_output(output_dir, rel_path):
    """Map the extension's relative path (e.g. 'StreamGrab/site/Title.mp4') to a safe absolute path."""
    root = Path(output_dir).resolve() if output_dir else default_root().resolve()
    if not any(is_within(root, r) for r in allowed_roots()):
        raise ValueError(f'Output folder not allowed: {root}. Add it to allowed_dirs in {CONFIG_PATH}')
    parts = [p for p in re.split(r'[\\/]+', rel_path or '') if p not in ('', '.')]
    if not parts or '..' in parts:
        raise ValueError('Invalid output filename')
    parts = [BAD_NAME_CHARS.sub('_', p).strip().rstrip('.') or '_' for p in parts]
    target = root.joinpath(*parts).resolve()
    if not is_within(target, root):
        raise ValueError('Output path escapes the output folder')
    target.parent.mkdir(parents=True, exist_ok=True)
    candidate, n = target, 1
    while candidate.exists():
        candidate = target.with_name(f'{target.stem} ({n}){target.suffix}')
        n += 1
    return candidate


def clean_headers(raw):
    out = {}
    for k, v in (raw or {}).items():
        if not isinstance(k, str) or not isinstance(v, str):
            continue
        if k.lower() not in REPLAY_HEADERS and not k.lower().startswith('x-'):
            continue
        if re.search(r'[\r\n]', k + v):  # header injection into ffmpeg -headers / urllib
            continue
        out[k] = v
    return out


def clamp_int(value, default, lo, hi):
    try:
        n = int(value)
    except (TypeError, ValueError):
        n = default
    return max(lo, min(hi, n))


def validate_spec(spec):
    if not JOB_ID_RE.match(str(spec.get('jobId', ''))):
        raise ValueError('Invalid jobId')
    if spec.get('type') not in JOB_TYPES:
        raise ValueError('Invalid job type')
    if spec.get('mode', 'video') not in MODES:
        raise ValueError('Invalid mode')
    for key in ('url', 'audioUrl'):
        val = spec.get(key) or ''
        if key == 'url' or val:
            if not re.match(r'^https?://', val, re.I):
                raise ValueError(f'{key} must be http(s)')
    return {
        'jobId': spec['jobId'],
        'type': spec['type'],
        'mode': spec.get('mode', 'video'),
        'url': spec['url'],
        'audioUrl': spec.get('audioUrl') or '',
        'headers': clean_headers(spec.get('headers')),
        'outputDir': spec.get('outputDir') or '',
        'relPath': spec.get('relPath') or '',
        'connections': clamp_int(spec.get('connections'), CONNECTIONS, 1, 16),
        'retries': clamp_int(spec.get('retries'), RETRIES, 0, 10),
        'timeout': clamp_int(spec.get('timeout'), 30, 5, 180),
    }


# --- Jobs -------------------------------------------------------------------

class Job:
    def __init__(self, spec):
        self.spec = spec
        self.id = spec['jobId']
        self.cancel_event = threading.Event()
        self.proc = None
        self.lock = threading.Lock()
        self.bytes = 0
        self.total = 0
        self.started = time.time()
        self.last_sent = 0.0

    def cancel(self):
        self.cancel_event.set()
        proc = self.proc
        if proc and proc.poll() is None:
            proc.kill()

    def check(self):
        if self.cancel_event.is_set():
            raise Cancelled()

    def add_bytes(self, n):
        with self.lock:
            self.bytes += n

    def report(self, fraction, stage, force=False):
        now = time.time()
        if not force and now - self.last_sent < PROGRESS_INTERVAL_S:
            return
        self.last_sent = now
        elapsed = max(0.1, now - self.started)
        send({
            'type': 'progress',
            'jobId': self.id,
            'progress': max(0.0, min(0.99, fraction)),
            'bytesReceived': self.bytes,
            'totalBytes': self.total,
            'speedBps': int(self.bytes / elapsed),
            'stage': stage,
        })


def http_open(url, headers, byte_range=None, timeout=30):
    req = urllib.request.Request(url, headers=headers)
    if byte_range:
        req.add_header('Range', f'bytes={byte_range[0]}-{byte_range[1]}')
    return urllib.request.urlopen(req, timeout=timeout)


def probe_size(url, headers, timeout=30):
    """(size, supports_ranges). size is None when unknown."""
    try:
        with http_open(url, headers, (0, 0), timeout) as resp:
            if resp.status == 206:
                m = re.search(r'/(\d+)\s*$', resp.headers.get('Content-Range', ''))
                if m:
                    return int(m.group(1)), True
            length = resp.headers.get('Content-Length')
            return (int(length) if length and resp.status == 200 else None), False
    except urllib.error.HTTPError as e:
        if e.code in (403, 404, 410):
            raise RuntimeError(f'HTTP {e.code} for {url} (link expired? reload the page)') from e
        return None, False


def fetch_range(job, url, headers, path, start, end):
    """Download [start, end] into path at offset start, retrying the whole range on failure."""
    for attempt in range(job.spec['retries'] + 1):
        written = 0
        try:
            with http_open(url, headers, (start, end), job.spec['timeout']) as resp, open(path, 'r+b') as f:
                if resp.status != 206:
                    raise RuntimeError(f'Server ignored Range request (HTTP {resp.status})')
                f.seek(start)
                while True:
                    job.check()
                    buf = resp.read(READ_BYTES)
                    if not buf:
                        break
                    f.write(buf)
                    written += len(buf)
                    job.add_bytes(len(buf))
            if written != end - start + 1:
                raise RuntimeError(f'Short range read ({written} of {end - start + 1} bytes)')
            return
        except Cancelled:
            raise
        except Exception:
            job.add_bytes(-written)
            if attempt == job.spec['retries']:
                raise
            time.sleep(min(8, 0.5 * 2 ** attempt))


def download_file(job, url, dest, progress_span=(0.0, 1.0)):
    headers = job.spec['headers']
    size, ranged = probe_size(url, headers, job.spec['timeout'])
    if size:
        job.total += size
    lo, hi = progress_span

    def tick(stage='fetching'):
        if job.total:
            job.report(lo + (hi - lo) * job.bytes / job.total, stage)

    if ranged and size and size > CHUNK_BYTES:
        with open(dest, 'wb') as f:
            f.truncate(size)
        ranges = [(s, min(s + CHUNK_BYTES, size) - 1) for s in range(0, size, CHUNK_BYTES)]
        with ThreadPoolExecutor(max_workers=job.spec['connections']) as pool:
            futures = [pool.submit(fetch_range, job, url, headers, dest, s, e) for s, e in ranges]
            try:
                while any(not fu.done() for fu in futures):
                    job.check()
                    for fu in futures:
                        if fu.done() and fu.exception():
                            fu.result()  # fail fast instead of waiting for the other ranges
                    tick()
                    time.sleep(0.2)
                for fu in futures:
                    fu.result()
            except BaseException:
                job.cancel_event.set()  # stop the other ranges quickly
                raise
        return

    # Single connection: unknown size, no range support, or small file.
    with http_open(url, headers, timeout=job.spec['timeout']) as resp, open(dest, 'wb') as f:
        if not size:
            length = resp.headers.get('Content-Length')
            if length:
                job.total += int(length)
        while True:
            job.check()
            buf = resp.read(READ_BYTES)
            if not buf:
                break
            f.write(buf)
            job.add_bytes(len(buf))
            tick()


def run_ffmpeg(job, inputs, output_args, dest, progress_span=(0.0, 1.0)):
    """inputs: list of (url_or_path, is_remote). Reports progress from ffmpeg's -progress output."""
    exe = ffmpeg_path()
    if not exe:
        raise RuntimeError('ffmpeg not found. Install it or set "ffmpeg" in ' + str(CONFIG_PATH))
    cmd = [exe, '-hide_banner', '-nostdin', '-y', '-nostats', '-progress', 'pipe:1']
    header_blob = ''.join(f'{k}: {v}\r\n' for k, v in job.spec['headers'].items())
    for src, remote in inputs:
        if remote:
            cmd += [
                '-protocol_whitelist', REMOTE_PROTOCOLS,
                '-reconnect', '1', '-reconnect_on_network_error', '1',
                '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
            ]
            if header_blob:
                cmd += ['-headers', header_blob]
        else:
            cmd += ['-protocol_whitelist', 'file']
        cmd += ['-i', src]
    cmd += output_args + [str(dest)]

    job.proc = subprocess.Popen(
        cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        creationflags=NO_WINDOW,
    )
    stderr_tail = deque(maxlen=25)
    duration = [0.0]

    def read_stderr():
        for raw in job.proc.stderr:
            line = raw.decode('utf-8', 'replace').rstrip()
            stderr_tail.append(line)
            m = re.search(r'Duration: (\d+):(\d+):(\d+(?:\.\d+)?)', line)
            if m and not duration[0]:
                h, mi, s = m.groups()
                duration[0] = int(h) * 3600 + int(mi) * 60 + float(s)

    err_thread = threading.Thread(target=read_stderr, daemon=True)
    err_thread.start()

    lo, hi = progress_span
    out_time = 0.0
    for raw in job.proc.stdout:
        key, _, val = raw.decode('utf-8', 'replace').strip().partition('=')
        if key == 'out_time_us' and val.isdigit():
            out_time = int(val) / 1e6
        elif key == 'total_size' and val.isdigit() and progress_span == (0.0, 1.0):
            job.bytes = int(val)  # stream jobs: bytes written is the best size signal
        elif key == 'progress':
            frac = out_time / duration[0] if duration[0] else 0.5
            job.report(lo + (hi - lo) * min(1.0, frac), 'fetching' if progress_span == (0.0, 1.0) else 'muxing')
    job.proc.wait()
    err_thread.join(timeout=2)
    job.check()
    if job.proc.returncode != 0:
        detail = ' | '.join(l for l in stderr_tail if l)[-600:]
        raise RuntimeError(f'ffmpeg failed ({job.proc.returncode}): {detail}')


def output_args(mode, has_separate_audio):
    if mode == 'audio_mp3':
        return ['-vn', '-c:a', 'libmp3lame', '-q:a', '2']
    if has_separate_audio:
        return ['-map', '0:v:0', '-map', '1:a:0', '-c', 'copy']
    return ['-c', 'copy']


def run_job(job, saved_paths):
    spec = job.spec
    final = resolve_output(spec['outputDir'], spec['relPath'])
    tmp = final.with_name(f'{final.stem}.sgpart{final.suffix}')
    work_dir = final.parent / f'.streamgrab_{job.id}'
    try:
        job.report(0, 'fetching', force=True)
        needs_ffmpeg = spec['type'] != 'direct' or spec['audioUrl'] or spec['mode'] == 'audio_mp3'
        if spec['type'] != 'direct':
            inputs = [(spec['url'], True)] + ([(spec['audioUrl'], True)] if spec['audioUrl'] else [])
            run_ffmpeg(job, inputs, output_args(spec['mode'], bool(spec['audioUrl'])), tmp)
        elif not needs_ffmpeg:
            download_file(job, spec['url'], tmp)
        else:
            # Download raw tracks with many connections, then mux/transcode locally.
            # Both tracks in parallel so their sizes are known up front and progress never goes backwards.
            work_dir.mkdir(exist_ok=True)
            sources = [spec['url']] + ([spec['audioUrl']] if spec['audioUrl'] else [])
            local = [work_dir / f'track{i}.bin' for i in range(len(sources))]
            with ThreadPoolExecutor(max_workers=len(sources)) as pool:
                futures = [pool.submit(download_file, job, u, p, (0.0, 0.9)) for u, p in zip(sources, local)]
                errors = []
                for fu in as_completed(futures):
                    if fu.exception():
                        errors.append(fu.exception())
                        job.cancel_event.set()  # stop the other track
                # Report the root cause, not the Cancelled it triggered in the other track.
                real = [e for e in errors if not isinstance(e, Cancelled)]
                if errors:
                    raise (real or errors)[0]
            run_ffmpeg(job, [(str(p), False) for p in local],
                       output_args(spec['mode'], len(local) > 1), tmp, (0.9, 1.0))
        os.replace(tmp, final)
        saved_paths.add(str(final))
        result = {'type': 'complete', 'jobId': job.id, 'path': str(final), 'size': final.stat().st_size}
    except Cancelled:
        result = {'type': 'error', 'jobId': job.id, 'error': 'Download cancelled'}
    except Exception as e:
        log(f'job {job.id} failed: {traceback.format_exc()}')
        result = {'type': 'error', 'jobId': job.id, 'error': str(e) or e.__class__.__name__}
    # Clean up before reporting, so "done" really means no temp files are left behind.
    try:
        tmp.unlink(missing_ok=True)
    except OSError:
        log(f'job {job.id}: could not remove {tmp}')
    shutil.rmtree(work_dir, ignore_errors=True)
    send(result)


# --- Main loop --------------------------------------------------------------

def handle(msg, jobs, saved_paths):
    kind = msg.get('type')
    if kind == 'hello':
        send({'type': 'hello', 'version': VERSION, 'ffmpeg': bool(ffmpeg_path()),
              'defaultDir': str(default_root())})
    elif kind == 'start':
        try:
            spec = validate_spec(msg.get('job') or {})
        except (ValueError, TypeError) as e:
            send({'type': 'error', 'jobId': str((msg.get('job') or {}).get('jobId', '')), 'error': str(e)})
            return
        job = Job(spec)
        jobs[job.id] = job

        def target():
            try:
                run_job(job, saved_paths)
            except Exception as e:  # resolve_output and other setup failures
                send({'type': 'error', 'jobId': job.id, 'error': str(e)})
            finally:
                jobs.pop(job.id, None)

        # Non-daemon: if Chrome closes the pipe, running downloads still finish.
        threading.Thread(target=target, name=f'job-{job.id}').start()
    elif kind == 'cancel':
        job = jobs.get(msg.get('jobId'))
        if job:
            job.cancel()
    elif kind in ('reveal', 'delete'):
        path = msg.get('path')
        if path not in saved_paths or not os.path.exists(path):
            return  # only act on files this host saved
        if kind == 'reveal':
            subprocess.Popen(['explorer', '/select,', path], creationflags=NO_WINDOW)
        else:
            os.remove(path)
            saved_paths.discard(path)


def main():
    jobs, saved_paths = {}, set()
    while True:
        msg = read_message()
        if msg is None:
            break
        try:
            handle(msg, jobs, saved_paths)
        except Exception:
            log(f'message failed: {traceback.format_exc()}')


if __name__ == '__main__':
    main()
