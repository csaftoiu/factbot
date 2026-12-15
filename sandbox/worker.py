"""One trusted supervisor per accepted socket and one confined Python worker."""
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


def execute(code, out, end):
    os.close(0)
    os.dup2(out, 1)
    os.dup2(out, 2)
    os.closerange(3, 32)
    os.environ.clear()
    resource.setrlimit(resource.RLIMIT_AS, (96 << 20, 96 << 20))
    confine()
    if not remaining(end):
        os._exit(1)
    exec(compile(code, '<factbot>', 'exec'), {'__name__': '__main__'})


def remaining(end):
    return max(0, (end - time.monotonic_ns()) / 1e9)


def supervise(peer, code, end):
    read, write = os.pipe()
    pid = os.fork()
    if pid == 0:
        try:
            execute(code, write, end)
        except BaseException as exc:
            print(f'{type(exc).__name__}: {exc}', flush=True)
            os._exit(1)
        os._exit(0)
    os.close(write)
    output = bytearray()
    reaped = False
    try:
        with selectors.DefaultSelector() as select:
            select.register(peer, selectors.EVENT_READ)
            select.register(read, selectors.EVENT_READ)
            while remaining(end):
                for key, _ in select.select(min(0.05, remaining(end))):
                    if key.fileobj == peer:
                        return None  # Further input and disconnect both cancel the run.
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
        result = supervise(peer, code, end)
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
