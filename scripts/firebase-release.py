"""Stage a signed SyncShot installer in Firebase Storage and update Hosting's release pointers."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import tempfile
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / "syncshot-landing"
BUCKET = "syncshot-v2.firebasestorage.app"
ANDROID_CERT = "17d0136e5ac92045c63a0eaf41a4e05994cb2f5fb5c1e4cf3e665fb8af46feb3"


def checksum(stream):
    digest = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b""):
        digest.update(block)
    return digest.hexdigest()


def publish(file, folder, name, content_type):
    with file.open("rb") as stream:
        digest = checksum(stream)
    storage_name = f"{Path(name).stem}-{digest}.apk" if folder == "android" else name
    key = f"releases/{folder}/{storage_name}"
    url = f"https://firebasestorage.googleapis.com/v0/b/{BUCKET}/o/{quote(key, safe='')}?alt=media"
    try:
        with urlopen(url, timeout=45) as response:
            remote = checksum(response)
    except HTTPError as error:
        if error.code != 404:
            raise
        # Immutable object. A simultaneous publisher cannot overwrite these bytes.
        subprocess.run(["gcloud", "storage", "cp", "--if-generation-match=0",
                        "--cache-control=public,max-age=31536000,immutable",
                        f"--content-type={content_type}", f'--content-disposition=attachment; filename="{name}"',
                        str(file), f"gs://{BUCKET}/{key}"], check=True)
        with urlopen(url, timeout=45) as response:
            remote = checksum(response)
    if remote != digest:
        raise SystemExit(f"Published {name} has a different SHA-256. Choose a new version.")
    return url, digest


def android(file):
    sdk = Path(os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT") or
               Path.home() / "Library/Android/sdk")
    builds = [p for p in (sdk / "build-tools").iterdir() if re.fullmatch(r"\d+\.\d+\.\d+", p.name)]
    tools = max(builds, key=lambda p: tuple(map(int, p.name.split("."))))
    cert = subprocess.check_output([tools / "apksigner", "verify", "--print-certs", file], text=True)
    signers = re.findall(r"certificate SHA-256 digest: ([0-9a-f]+)", cert)
    if signers != [ANDROID_CERT]:
        raise SystemExit("Unexpected Android signing certificate.")
    info = subprocess.check_output([tools / "aapt", "dump", "badging", file], text=True)
    pkg = re.search(r"^package: name='com\.app\.syncshot' versionCode='(\d+)' versionName='(\d+\.\d+\.\d+)'", info, re.M)
    if not pkg or "application-debuggable" in info:
        raise SystemExit("Expected a SyncShot release APK.")
    code, version = pkg.groups()
    manifest = SITE / "public/android-update.json"
    if manifest.exists() and int(code) < json.loads(manifest.read_text())["versionCode"]:
        raise SystemExit("Refusing to downgrade Android feed.")
    try:
        with urlopen("https://syncshot-app.web.app/android-update.json", timeout=30) as response:
            live = json.load(response)
    except HTTPError as error:
        if error.code != 404:
            raise
    else:
        with file.open("rb") as stream:
            digest = checksum(stream)
        if int(code) < live["versionCode"] or (int(code) == live["versionCode"] and digest != live["sha256"]):
            raise SystemExit("Android versionCode must increase for a changed live binary.")
    url, digest = publish(file, "android", f"SyncShot-Android-{version}.apk", "application/vnd.android.package-archive")
    write_json(manifest, dict(versionCode=int(code), versionName=version, url=url, sha256=digest))
    return url


def macos(bundle):
    with (bundle / "Contents/Info.plist").open("rb") as stream:
        info = plistlib.load(stream)
    version = info["CFBundleShortVersionString"]
    if bundle.name != "SyncShot.app" or info["CFBundleIdentifier"] != "com.aakashnarukula.syncshot" or not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise SystemExit("Expected a versioned SyncShot.app.")
    subprocess.run(["codesign", "--verify", "--deep", "--strict", bundle], check=True)
    binary = bundle / "Contents/MacOS" / info["CFBundleExecutable"]
    if subprocess.check_output(["lipo", "-archs", binary], text=True).strip() != "arm64":
        raise SystemExit("Expected the Apple Silicon build.")
    with tempfile.TemporaryDirectory() as directory:
        name = f"SyncShot-macOS-{version}-Apple-Silicon.zip"
        archive = Path(directory) / name
        subprocess.run(["ditto", "-c", "-k", "--sequesterRsrc", "--keepParent", bundle, archive], check=True)
        return publish(archive, "macos", name, "application/zip")[0]


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--android-apk", type=Path)
    group.add_argument("--mac-app", type=Path)
    args = parser.parse_args()
    if args.android_apk:
        source, url = "/download/android", android(args.android_apk)
    else:
        source, url = "/download/mac", macos(args.mac_app)
    config = SITE / "firebase.json"
    data = json.loads(config.read_text())
    redirects = data["hosting"].setdefault("redirects", [])
    redirects[:] = [entry for entry in redirects if entry["source"] != source]
    redirects.append({"source": source, "destination": url, "type": 302})
    redirects.sort(key=lambda entry: entry["source"])
    write_json(config, data)
    print(f"Verified {url}. Deploy hosting:landing to promote {source}.")


if __name__ == "__main__":
    main()
