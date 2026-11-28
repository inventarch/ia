from pathlib import Path
from collections import Counter
import base64, difflib, hashlib, io, json, os, shutil, subprocess, sys, tarfile, zipfile

root = Path.cwd()
tmp = Path(os.environ["RUNNER_TEMP"])
seven = tmp / "ts7-public"
catalog = {}
for parent in ("apps", "packages", ".ia/src/systems"):
    for manifest in (root / parent).glob("*/package.json"):
        p = json.loads(manifest.read_text())
        if not p.get("private") and p.get("scripts", {}).get("build") == "tsc -p tsconfig.json":
            catalog[p["name"]] = manifest.parent
assert len(catalog) == 18, sorted(catalog)

def kind(name):
    if name.endswith(".d.ts"): return "DTS"
    if name.endswith(".js"): return "JS"
    if name.endswith(".d.ts.map"): return "DTS_MAP"
    if name.endswith(".js.map"): return "JS_MAP"
    return None

def files(directory):
    return {p.relative_to(directory).as_posix(): p.read_bytes() for p in directory.rglob("*")
            if p.is_file() and kind(p.name)}

def sha(b):
    return hashlib.sha256(b).hexdigest()

def different(a, b):
    return sorted(p for p in a.keys() | b.keys() if a.get(p) != b.get(p))

def counts(paths):
    return dict(sorted(Counter(kind(p) for p in paths).items()))

if sys.argv[1] == "checkpoint":
    with zipfile.ZipFile(tmp / "inventarch-382.vsix") as archive:
        assert archive.testzip() is None
        binary = archive.read("extension/THIRD_PARTY_NOTICES.txt")
        assert binary == (root / "apps/vscode/THIRD_PARTY_NOTICES.txt").read_bytes()
        for required in (b"minimatch@11.0.9", b"vscode-languageclient@12.0.0",
                         b"vscode-languageserver@11.0.2", b"semver@7.8.6"):
            assert required in binary, required
        assert b"minimatch@11.0.3" not in binary
        assert "extension/package.json" in archive.namelist()
        for file in ("dist/extension.cjs", "dist/server.cjs"):
            assert archive.read("extension/"+file) == (root / "apps/vscode" / file).read_bytes(), file
        print("VSIX verified", sha((tmp / "inventarch-382.vsix").read_bytes()), "notices", sha(binary))
    for name, path in sorted(catalog.items()):
        items = files(path / "dist")
        assert any(kind(p) == "JS" for p in items) and any(kind(p) == "DTS" for p in items), name
        for p,b in items.items():
            dest = seven / name.split("/")[-1] / p
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(b)
        print("TS7", name, counts(items))
else:
    out = tmp / "public-382"
    out.mkdir(exist_ok=True)
    report = []
    for name, path in sorted(catalog.items()):
        old, new = files(path / "dist"), files(seven / name.split("/")[-1])
        command = ["npm","pack","--json","--ignore-scripts","--pack-destination",str(out), name+"@3.11.0"]
        result = json.loads(subprocess.check_output(command, text=True))[0]
        assert result["name"] == name and result["version"] == "3.11.0"
        archive = (out / result["filename"]).read_bytes()
        assert result["integrity"] == "sha512-"+base64.b64encode(hashlib.sha512(archive).digest()).decode()
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
            published = {m.name[len("package/dist/"):]: tar.extractfile(m).read() for m in tar
                         if m.isfile() and m.name.startswith("package/dist/") and kind(m.name)}
        assert published and old and new, name
        compiler = different(old,new)
        release = different(published,new)
        old_release = different(published,old)
        row = dict(package=name, compiler=counts(compiler), published_to_new=counts(release),
                   published_to_old=counts(old_release), archive_integrity=result["integrity"],
                   added=[p for p in compiler if p not in old], removed=[p for p in compiler if p not in new])
        report.append(row)
        print("PACKAGE", json.dumps(row, separators=(",",":")))
        for p in compiler:
            if kind(p) != "DTS": continue
            a = old.get(p,b"").decode().splitlines()
            b = new.get(p,b"").decode().splitlines()
            delta = list(difflib.unified_diff(a,b,fromfile="5.9.3/"+p,tofile="7.0.2/"+p,n=0))
            print("DTS_DIFF",name,p,len(delta))
            print("\n".join(delta[:65]))
        js = [p for p in compiler if kind(p) == "JS"]
        if js:
            p=js[0]
            print("JS_SAMPLE",name,p)
            print("\n".join(list(difflib.unified_diff(old.get(p,b"").decode().splitlines(),
                  new.get(p,b"").decode().splitlines(),n=0))[:22]))
    print("EMIT_SUMMARY="+json.dumps(report,separators=(",",":")))
