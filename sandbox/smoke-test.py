"""Opt-in: verify worker isolation offline or through an installed activation socket."""
import json
import pathlib
import socket
import subprocess
import sys
import time

socket_path = sys.argv[2] if sys.argv[1] == '--socket' else None



def launch(code, duration=3):
    request = json.dumps({'deadline':str(time.monotonic_ns()+int(duration*1e9)), 'code':code}).encode()+b'\n'
    if socket_path:
        client = socket.socket(socket.AF_UNIX)
        client.settimeout(8)
        client.connect(socket_path)
        client.sendall(request)
        return client, None
    root = pathlib.Path(sys.argv[1]).absolute()
    unit = pathlib.Path(__file__).with_name('factbot-python@.service').read_text()
    properties = [
        '--property=' + line for line in unit.split('[Service]\n')[1].splitlines()
        if line and not line.startswith(('ExecStart=', 'RootDirectory=', 'Standard'))
    ]
    client, server = socket.socketpair()
    with server:
        process = subprocess.Popen(
            ['sudo', '-n', 'systemd-run', '--quiet', '--wait', '--pipe',
             '--property=RootDirectory='+str(root), *properties,
             '/usr/bin/python3', '-I', '-S', '-B', '-u', '/worker.py'],
            stdin=server, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    client.settimeout(8)
    client.sendall(request)
    return client, process


def run(code, duration=3):
    conn, process = launch(code, duration)
    with conn:
        with conn.makefile('rb') as reply:
            response = reply.read()
    if process:
        _, err = process.communicate(timeout=8)
        assert process.returncode == 0, err.decode()
    return json.loads(response) if response else None


assert run("""
import math, os, socket, ctypes
print(math.isqrt(81) + 33)
assert not os.environ
for path in ('/proc/self/environ', '/etc/passwd', '/opt/factbot', '/run/systemd/notify', '/dev/null'):
    assert not os.path.exists(path), path
for call in (lambda: socket.socket(), os.fork, lambda: os.kill(os.getppid(), 0),
             lambda: os.execve('/usr/bin/python3', ['python3'], {}), lambda: open('/new', 'w')):
    try:
        call()
    except OSError:
        continue
    raise AssertionError('Forbidden operation succeeded')
for fd in (0, 3, 4):
    try:
        os.fstat(fd)
    except OSError:
        continue
    raise AssertionError('Unexpected open descriptor')
""") == {'status':'ok', 'output':'42\n'}
assert run("print('x'*20000)")['status'] == 'output_limit'
assert run('while True: pass', 0.5) is None
if not socket_path:
    conn, process = launch('while True: pass', 10)
    conn.close()
    _, err = process.communicate(timeout=3)
    assert process.returncode == 0, err.decode()
print('socket activation, arithmetic, isolation, output cap and deadline verified' if socket_path else
      'sandbox arithmetic, isolation, output cap, deadline and disconnect verified')
