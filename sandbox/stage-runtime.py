"""Build a fresh isolated runtime on the target distribution, without copying host config."""
import pathlib
import re
import shutil
import subprocess
import sys
import sysconfig

root = pathlib.Path(sys.argv[1]).absolute()
stdlib = pathlib.Path(sysconfig.get_path('stdlib'))
interpreter = pathlib.Path(sys.executable)
if interpreter != pathlib.Path('/usr/bin/python3'):
    raise RuntimeError('Run staging with /usr/bin/python3')
root.mkdir(mode=0o755)
omit = shutil.ignore_patterns('site-packages', 'dist-packages', '__pycache__',
                             'test', 'tests', 'ensurepip', 'tkinter', '_tkinter.*')
shutil.copytree(stdlib, root / stdlib.relative_to('/'),
                ignore=omit,
                symlinks=True)
libseccomp = subprocess.check_output([shutil.which('ldconfig') or '/sbin/ldconfig', '-p'], text=True)
seccomp_path = re.search(r'libseccomp\.so\.2 .* => (/\S+)', libseccomp)[1]
libraries = {pathlib.Path(seccomp_path)}
extensions = sorted((stdlib / 'lib-dynload').glob('*.so'))
excluded = omit('', [path.name for path in extensions])
for executable in [interpreter, pathlib.Path(seccomp_path),
                   *(path for path in extensions if path.name not in excluded)]:
    links = subprocess.check_output(['ldd', str(executable)], text=True)
    if 'not found' in links:
        raise RuntimeError(f'Missing dependency for {executable}')
    libraries.update(pathlib.Path(path) for path in re.findall(r'(?:^\s*|=> )(/\S+) \(', links, re.M))
for source in libraries | {interpreter}:
    target = root / source.relative_to('/')
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, target)
shutil.copy2(pathlib.Path(__file__).with_name('worker.py'), root / 'worker.py')
