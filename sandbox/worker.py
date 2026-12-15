"""One trusted supervisor per accepted socket and one confined Python worker."""
import base64
import ctypes
import errno
import json
import os
import resource
import selectors
import signal
import socket
import time

SOURCE_LIMIT = 16384
OUTPUT_LIMIT = 8192
HTTP_REQUEST_LIMIT = 48 * 1024
HTTP_RESPONSE_LIMIT = 4 * ((1024 * 1024 + 2) // 3) + 52 * 1024
WALL_LIMIT_NS = 120_000_000_000
seccomp = ctypes.CDLL('libseccomp.so.2')
seccomp.seccomp_init.argtypes = [ctypes.c_uint32]
seccomp.seccomp_init.restype = ctypes.c_void_p
seccomp.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
seccomp.seccomp_rule_add.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
seccomp.seccomp_load.argtypes = [ctypes.c_void_p]
seccomp.seccomp_release.argtypes = [ctypes.c_void_p]


def confine():
    allow = 0x7fff0000
    policy = seccomp.seccomp_init(0x00050000 | errno.EPERM)
    if not policy:
        raise RuntimeError('seccomp init failed')
    # Allow interpreter memory management, library reads and pipe I/O only.
    names = ('read write readv writev close fstat newfstatat statx lseek '
             'openat getdents64 readlink readlinkat pread64 '
             'brk mmap mprotect munmap mremap madvise '
             'getrandom getpid gettid getuid geteuid getgid getegid '
             'clock_gettime clock_nanosleep nanosleep '
             'rt_sigaction rt_sigprocmask rt_sigreturn sigaltstack '
             'futex sched_getaffinity exit exit_group').split()
    try:
        for name in names:
            number = seccomp.seccomp_syscall_resolve_name(name.encode())
            if number < 0 or seccomp.seccomp_rule_add(policy, allow, number, 0) != 0:
                raise RuntimeError('seccomp rule failed')
        if seccomp.seccomp_load(policy) != 0:
            raise RuntimeError('seccomp load failed')
    finally:
        seccomp.seccomp_release(policy)


def http_helpers(request, response):
    reader = os.fdopen(response, 'rb')
    writer = os.fdopen(request, 'wb')

    def request_http(method, url, data=b'', content_type=None):
        if not isinstance(url, str) or len(url.encode()) > 4096:
            raise ValueError('Expected a public HTTP URL of at most 4096 UTF-8 bytes')
        if isinstance(data, str):
            data = data.encode()
        if not isinstance(data, bytes) or len(data) > 16384:
            raise ValueError('POST data must be string or bytes up to 16 KiB')
        if content_type not in (None, 'application/json', 'application/x-www-form-urlencoded'):
            raise ValueError('POST content type must be JSON or form')
        frame = json.dumps({'type':'http', 'method':method, 'url':url,
                            'body':base64.b64encode(data).decode(), 'contentType':content_type})
        writer.write(frame.encode() + b'\n')
        writer.flush()
        result = json.loads(reader.readline(HTTP_RESPONSE_LIMIT))
        if 'error' in result:
            raise OSError(result['error'])
        return {'status':result['status'], 'content_type':result['contentType'],
                'body':base64.b64decode(result['body'])}

    def http_get(url):
        return request_http('GET', url)

    def http_post(url, data, content_type='application/json'):
        return request_http('POST', url, data, content_type)

    return {'http_get':http_get, 'http_post':http_post}


def execute(code, out, end, network):
    os.close(0)
    os.dup2(out, 1)
    os.dup2(out, 2)
    for fd in range(3, 32):
        if fd not in network:
            try:
                os.close(fd)
            except OSError:
                pass
    helpers = http_helpers(*network) if network else {}
    os.environ.clear()
    resource.setrlimit(resource.RLIMIT_AS, (96 << 20, 96 << 20))
    confine()
    if not remaining(end):
        os._exit(1)
    exec(compile(code, '<factbot>', 'exec'), {'__name__': '__main__', **helpers})


def remaining(end):
    return max(0, (end - time.monotonic_ns()) / 1e9)


def supervise(peer, code, end, network):
    read, write = os.pipe()
    if network:
        request, request_write = os.pipe()
        response_read, response = os.pipe()
    pid = os.fork()
    if pid == 0:
        try:
            execute(code, write, end, (request_write, response_read) if network else ())
        except BaseException as exc:
            print(f'{type(exc).__name__}: {exc}', flush=True)
            os._exit(1)
        os._exit(0)
    os.close(write)
    output = bytearray()
    sent = False
    http_frames = 0
    request_frame = bytearray()
    response_frame = bytearray()
    unwritten = None
    if network:
        os.close(request_write)
        os.close(response_read)
        os.set_blocking(response, False)
    reaped = False
    try:
        with selectors.DefaultSelector() as select:
            select.register(peer, selectors.EVENT_READ)
            select.register(read, selectors.EVENT_READ)
            if network:
                select.register(request, selectors.EVENT_READ)
            while remaining(end):
                for key, _ in select.select(min(0.05, remaining(end))):
                    if key.fileobj == peer:
                        if not sent or unwritten is not None:
                            return None
                        chunk = peer.recv(min(65536, HTTP_RESPONSE_LIMIT + 1 - len(response_frame)))
                        if not chunk:
                            return None
                        response_frame.extend(chunk)
                        if len(response_frame) > HTTP_RESPONSE_LIMIT:
                            return None
                        if b'\n' in chunk:
                            if not response_frame.endswith(b'\n') or b'\n' in chunk[:-1]:
                                return None
                            unwritten = memoryview(response_frame)
                            select.register(response, selectors.EVENT_WRITE)
                        continue
                    if network and key.fileobj == response:
                        unwritten = unwritten[os.write(response, unwritten):]
                        if not unwritten:
                            select.unregister(response)
                            unwritten = None
                            response_frame = bytearray()
                            sent = False
                            select.register(request, selectors.EVENT_READ)
                        continue
                    if network and key.fileobj == request:
                        chunk = os.read(request, HTTP_REQUEST_LIMIT + 1 - len(request_frame))
                        if not chunk:
                            select.unregister(request)
                            continue
                        request_frame.extend(chunk)
                        if len(request_frame) > HTTP_REQUEST_LIMIT:
                            return None
                        if b'\n' in chunk:
                            if not request_frame.endswith(b'\n') or b'\n' in chunk[:-1]:
                                return None
                            http_frames += 1
                            if http_frames > 7:
                                return None
                            select.unregister(request)
                            peer.settimeout(remaining(end))
                            peer.sendall(request_frame)
                            sent = True
                            request_frame.clear()
                        continue
                    chunk = os.read(read, OUTPUT_LIMIT + 1 - len(output))
                    if not chunk:
                        select.unregister(read)
                    output.extend(chunk)
                    if len(output) > OUTPUT_LIMIT:
                        return 'output_limit', output[:OUTPUT_LIMIT]
                exited, status = os.waitpid(pid, os.WNOHANG)
                if exited:
                    reaped = True
                    # A final drain is safe after the child has closed its only pipe.
                    if read in select.get_map():
                        output.extend(os.read(read, OUTPUT_LIMIT + 1 - len(output)))
                    if len(output) > OUTPUT_LIMIT:
                        return 'output_limit', output[:OUTPUT_LIMIT]
                    return ('ok' if status == 0 else 'failed'), output
        return None
    finally:
        os.close(read)
        if network:
            os.close(request)
            os.close(response)
        if not reaped:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)


def main():
    with socket.socket(fileno=0) as peer:
        end = time.monotonic_ns() + WALL_LIMIT_NS
        request = bytearray()
        while not request.endswith(b'\n'):
            if not remaining(end):
                return
            peer.settimeout(remaining(end))
            chunk = peer.recv((6 * SOURCE_LIMIT + 128) - len(request))
            if not chunk:
                return
            request.extend(chunk)
        data = json.loads(request)
        end = min(end, int(data['deadline']))
        code = data['code']
        if not remaining(end) or len(code.encode()) > SOURCE_LIMIT:
            return
        result = supervise(peer, code, end, data.get('network') == 1)
        if result and remaining(end):
            status, output = result
            peer.settimeout(remaining(end))
            peer.sendall(json.dumps({'status':status, 'output':output.decode(errors='replace')},
                                    ensure_ascii=False).encode())


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError):
        pass
