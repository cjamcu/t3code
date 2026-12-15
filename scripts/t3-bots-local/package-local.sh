#!/bin/bash
set -euo pipefail
umask 077
cd "$HOME/Develop/t3code"
base="$HOME/.t3-bots-dev"
target="$HOME/Applications/T3 Bots.app"
identity="$(cat "$base/signing-identity")"
if [[ ! "$identity" =~ ^[A-Fa-f0-9]{40}$ ]] || ! security find-identity -v -p codesigning | awk -v fp="$identity" '$2==fp { found=1 } END{exit !found}'; then
  echo "Falta la identidad local de T3 Bots. Revisa $base/signing-identity." >&2
  exit 1
fi
work="$(mktemp -d "$base/build-app-XXXXXX")"
bundle="$work/T3 Bots.app"
cp -cR apps/desktop/node_modules/electron/dist/Electron.app "$bundle"
res="$bundle/Contents/Resources"
app="$res/app"
mv "$bundle/Contents/MacOS/Electron" "$bundle/Contents/MacOS/T3 Bots"
mkdir -p "$app/apps/desktop" "$app/apps/server" "$res/apple-speech" "$HOME/Library/Application Support/t3code-bots"
cp native/apple-speech/build/*/t3-apple-speech "$res/apple-speech/"
cp apps/desktop/.electron-runtime/icon-dev.icns "$res/electron.icns"
rm "$res/default_app.asar"
rsync -a --exclude='*.map' apps/desktop/dist-electron "$app/apps/desktop/"
rsync -a --exclude='*.map' apps/server/dist "$app/apps/server/"
for dir in desktop server; do
  cp "apps/$dir/package.json" "$app/apps/$dir/"
done
T3_STAGE="$app" node < "$base/desktop-deps.mjs"
cp -R node_modules/.pnpm/toqr@*/node_modules/toqr "$app/node_modules/"
cp "$base/pair.html" "$base/pair-preload.cjs" "$app/"
cp "$base/desktop-boot.cjs" "$app/start.cjs"
python3 - "$bundle" <<'PY'
import json,sys,plistlib,pathlib
c=pathlib.Path(sys.argv[1])/'Contents'
p=c/'Info.plist'
d=plistlib.loads(p.read_bytes())
version=json.loads((c/'Resources/app/apps/server/package.json').read_text())['version']
d.update(CFBundleIdentifier='uk.cjam.t3bots', CFBundleExecutable='T3 Bots', CFBundleName='T3 Bots', CFBundleDisplayName='T3 Bots', CFBundleShortVersionString=version, CFBundleVersion=str(int(plistlib.loads((pathlib.Path.home()/"Applications/T3 Bots.app/Contents/Info.plist").read_bytes())["CFBundleVersion"])+1), NSMicrophoneUsageDescription='Dictar mensajes en T3 Bots.',NSCameraUsageDescription='Usar la cámara en T3 Bots cuando lo solicites.',NSLocalNetworkUsageDescription='Conectar T3 Bots con tus dispositivos de Tailscale.')
p.write_bytes(plistlib.dumps(d))
root=c/'Resources/app'
(root/'package.json').write_text(json.dumps(dict(name='t3-bots',productName='T3 Bots',version=version,main='start.cjs')))
import uuid
server=root/'apps/server'
stamp=dict(build=d['CFBundleVersion'], version=json.loads((server/'package.json').read_text())['version'], nonce=uuid.uuid4().hex)
(server/'dist/client/t3-bots-build.json').write_text(json.dumps(stamp))
m=root/'apps/desktop/dist-electron/main.cjs'
s=m.read_text()
for prev,new in [('current: "t3code-v2"','current: "t3code-bots"'),('displayName: `${APP_BASE_NAME} (${stageLabel})`','displayName: "T3 Bots"'),('APP_BASE_NAME = "T3 Code"','APP_BASE_NAME = "T3 Bots"')]:
 assert s.count(prev)==1,prev
 s=s.replace(prev,new)
assert s.count('role: "about",')==1
s=s.replace('role: "about",','label: "Vincular dispositivo…", click: () => globalThis.pairT3Bots() }, {role: "about",')
m.write_text(s)
PY
codesign --force --deep --sign "$identity" --timestamp=none "$bundle"
codesign --verify --deep --strict "$bundle"
# An update must still satisfy the signing requirement of the installed app.
if ! codesign -dv --verbose=4 "$target" 2>&1 | grep '^Signature=adhoc$' >/dev/null; then
  previous="$(codesign -dr - "$target" 2>&1 | sed -n 's/^designated => //p')"
  test -n "$previous"
  codesign --verify --strict -R="$previous" "$bundle"
fi
tools="$PWD/scripts/t3-bots-local"
cp "$tools/reopen.py" "$tools/install.command" "$work/"
chmod 700 "$work/install.command"
/usr/bin/swiftc "$tools/window.swift" -o "$work/window"
/usr/bin/python3 - "$target" "$bundle" "$work" <<'PYPLAN'
import json, pathlib, plistlib, subprocess, sys
live, bundle, work = map(pathlib.Path, sys.argv[1:])
def digest(app):
    info=plistlib.loads((app/"Contents/Info.plist").read_bytes())
    if info["CFBundleIdentifier"] != "uk.cjam.t3bots":
        raise SystemExit("Identidad inesperada")
    output=subprocess.run(["/usr/bin/codesign","-dv","--verbose=4",str(app)],check=True,capture_output=True,text=True)
    return next(line.split("=",1)[1] for line in output.stderr.splitlines() if line.startswith("CDHash="))
expected=json.loads((bundle/"Contents/Resources/app/apps/server/dist/client/t3-bots-build.json").read_bytes())
(work/"plan.json").write_text(json.dumps(dict(previous=digest(live),candidate=digest(bundle),expected=expected)))
PYPLAN
echo "Candidata preparada, sin instalar. Cuando T3 Bots esté cerrado ejecuta $work/install.command"
