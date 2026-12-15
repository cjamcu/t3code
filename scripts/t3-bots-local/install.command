#!/usr/bin/python3
"""Instala la compilación local preparada una vez que T3 Bots esté cerrado."""
import ctypes, json, os, pathlib, plistlib, sqlite3, subprocess, sys
root = pathlib.Path(__file__).resolve().parent
home = pathlib.Path.home()
state = home / '.t3-bots-dev/userdata'
live = home / 'Applications/T3 Bots.app'
candidate = root / 'T3 Bots.app'
backup = root / 'T3 Bots anterior.backup'
def refuse(reason):
    sys.exit('Sin cambios. ' + reason)
def verify(app, expected):
    if app.is_symlink() or not app.is_dir():
        refuse('No encuentro la copia esperada de T3 Bots.')
    info = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
    if info['CFBundleIdentifier'] != 'uk.cjam.t3bots':
        refuse('Identificador de aplicación distinto.')
    subprocess.run(['/usr/bin/codesign','--verify','--deep','--strict',str(app)],check=True)
    sig = subprocess.run(['/usr/bin/codesign','-dv','--verbose=4',str(app)],check=True,stderr=subprocess.PIPE,text=True).stderr
    if ('CDHash=' + expected) not in sig.splitlines():
        refuse('La aplicación cambió desde la verificación.')
def idle():
    processes = subprocess.check_output(['/bin/ps','-axo','comm='],text=True)
    if any(line.strip().endswith('/T3 Bots.app/Contents/MacOS/T3 Bots') for line in processes.splitlines()):
        refuse('T3 Bots sigue abierto. Espera a que terminen los turnos y ciérralo con ⌘Q.')
    runtime = state / 'server-runtime.json'
    if runtime.exists():
        pid = int(json.loads(runtime.read_text())['pid'])
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            pass
        else:
            refuse('El servidor del perfil sigue en ejecución.')
    db = state / 'statev2.sqlite'
    owners = subprocess.run(['/usr/sbin/lsof','-t',str(db)],capture_output=True)
    if owners.returncode != 1 or owners.stdout or owners.stderr:
        refuse('La base de datos está abierta o no se pudo verificar.')
    con = sqlite3.connect(db.as_uri()+'?mode=ro&immutable=1', uri=True)
    try:
        active = con.execute("select count(*) from orchestration_v2_projection_runs where status in ('preparing','queued','running','starting','waiting')").fetchone()[0]
        if active:
            refuse('Hay turnos pendientes. Vuelve a T3 Bots para revisarlos.')
    finally:
        con.close()
    wal = pathlib.Path(str(db)+'-wal')
    if wal.exists() and wal.stat().st_size:
        refuse('El perfil todavía tiene cambios sin consolidar.')
if len(sys.argv)>1 and sys.argv[1:]!=['--check']:
    refuse('Argumentos desconocidos.')
if backup.exists():
    refuse('Ya se guardó una copia anterior.')
from reopen import reopen
plan = json.loads((root / "plan.json").read_bytes())
verify(live, plan["previous"])
verify(candidate, plan["candidate"])
expected = plan["expected"]
if json.loads((candidate / "Contents/Resources/app/apps/server/dist/client/t3-bots-build.json").read_bytes()) != expected:
    refuse("La marca de compilación no coincide.")
helper = root / "window"
if not helper.is_file() or not os.access(helper, os.X_OK):
    refuse("Falta el verificador de ventana.")
idle()
if len(sys.argv)>1:
    print('Comprobación terminada sin instalar.')
    sys.exit(0)
swap = ctypes.CDLL(None,use_errno=True).renamex_np
swap.argtypes = (ctypes.c_char_p,ctypes.c_char_p,ctypes.c_uint)
swap.restype = ctypes.c_int
# Darwin RENAME_SWAP. Las dos carpetas cambian de lugar de forma atómica.
if swap(os.fsencode(live),os.fsencode(candidate),2):
    refuse(os.strerror(ctypes.get_errno()))
candidate.rename(backup)
print("Instalada. Copia anterior en", backup, flush=True)
reopen(live, state, helper, expected)
