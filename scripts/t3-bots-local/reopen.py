"""Post-swap checks for the local macOS build. All probes are read only."""
import datetime
import http.client
import json
import plistlib
import subprocess
import time


class NotReady(Exception):
    pass


def command(*args):
    return subprocess.check_output(args, text=True, timeout=3, stderr=subprocess.DEVNULL).strip()


def fetch(port, path):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        connection.request("GET", path, headers={"Cache-Control": "no-cache"})
        response = connection.getresponse()
        if response.status != 200:
            raise NotReady("servidor sin respuesta válida")
        return response.read(65536)
    finally:
        connection.close()


def check(app, state, helper, expected, started):
    contents = app / "Contents"
    info = plistlib.loads((contents / "Info.plist").read_bytes())
    if (info["CFBundleIdentifier"] != "uk.cjam.t3bots" or
            info["CFBundleVersion"] != expected["build"]):
        raise NotReady("identidad de la aplicación incorrecta")
    try:
        desktop = int(command(str(helper), str(app), str(started)))
    except (ValueError, subprocess.SubprocessError) as error:
        raise NotReady("sin ventana visible de la nueva aplicación") from error
    runtime = json.loads((state / "server-runtime.json").read_bytes())
    pid, port = runtime["pid"], runtime["port"]
    boot = datetime.datetime.fromisoformat(runtime["startedAt"].replace("Z", "+00:00"))
    if (boot.timestamp() < started or runtime.get("devUrl") or port != 13773 or
            type(pid) is not int or pid <= 1 or desktop <= 1 or
            runtime["serverVersion"] != expected["version"]):
        raise NotReady("servidor antiguo o de otra versión")
    parent = command("/bin/ps", "-p", str(pid), "-o", "ppid=")
    listeners = command("/usr/sbin/lsof", "-nP", "-a", "-p", str(pid),
                        "-iTCP:" + str(port), "-sTCP:LISTEN", "-t")
    if parent != str(desktop) or listeners.splitlines() != [str(pid)]:
        raise NotReady("el servidor no pertenece a esta ventana")
    descriptor = json.loads(fetch(port, "/.well-known/t3/environment"))
    if not isinstance(descriptor, dict) or not descriptor.get("environmentId") or descriptor.get("serverVersion") != expected["version"]:
        raise NotReady("T3 aún no está listo")
    if json.loads(fetch(port, "/t3-bots-build.json")) != expected:
        raise NotReady("el servidor sirve otra compilación")
    return desktop, pid


def reopen(app, state, helper, expected, timeout=150):
    started = time.time()
    try:
        subprocess.run(["/usr/bin/open", str(app)], check=True, timeout=10)
    except (OSError, subprocess.SubprocessError) as error:
        raise SystemExit("Instalada. macOS no confirmó la solicitud de apertura. Abre T3 Bots manualmente.") from error
    deadline = time.monotonic() + timeout
    previous = None
    reason = "sin confirmación estable"
    while time.monotonic() < deadline:
        try:
            current = check(app, state, helper, expected, started)
            if previous == current:
                print("Compilación reabierta y verificada", expected["build"],
                      "· ventana PID", current[0], "· servidor PID", current[1])
                return
            previous = current
            reason = "sin segunda confirmación"
        except (NotReady, OSError, KeyError, ValueError, TypeError, subprocess.SubprocessError,
                http.client.HTTPException, plistlib.InvalidFileException) as error:
            previous = None
            reason = str(error) if isinstance(error, NotReady) else "servidor aún no verificable"
        time.sleep(1)
    raise SystemExit("Instalada, apertura sin confirmar (" + reason +
                     "). Comprueba T3 Bots y ábrelo manualmente si hace falta. Se conserva la copia anterior.")
