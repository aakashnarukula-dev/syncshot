"""Stage signed installers and publish Android updates through Firebase."""
import argparse
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import subprocess
import tempfile
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / "syncshot-landing"
PROJECT = "syncshot-v2"
SITE_URL = "https://syncshot-app.web.app"
BUCKET = "syncshot-v2.firebasestorage.app"


@dataclass(frozen=True)
class AndroidChannel:
    feed: str
    download: str
    topic: str
    certificate: str


ANDROID_CHANNELS = {
    "current": AndroidChannel(
        "/android-update-v3.json", "/download/android-v3", "syncshot_android_releases_v3",
        "87aded50ea5aa64b64df35e660fa0d3d01a6217ca2d0cc7d312521f22668c531",
    ),
    "v2": AndroidChannel(
        "/android-update-v2.json", "/download/android-v2", "syncshot_android_releases_v2",
        "07ee0e7bbba1cb677ee93abee7cb5ec037271e971636b3d3b5a74e4a2c3b3383",
    ),
    "legacy": AndroidChannel(
        "/android-update.json", "/download/android", "syncshot_android_releases",
        "17d0136e5ac92045c63a0eaf41a4e05994cb2f5fb5c1e4cf3e665fb8af46feb3",
    ),
}


def checksum(stream):
    digest = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b""):
        digest.update(block)
    return digest.hexdigest()


def verify_native_release():
    # Run before either installer can enter Storage. Never wait for a hosted
    # runner from the publishing command. An Android-only publisher on another
    # OS still gets the independent check when its update manifest is pushed.
    if platform.system() != "Darwin":
        print("Native Apple Silicon verification will run on the release manifest push.")
        return
    script = ROOT / "scripts" / "check-apple-silicon.sh"
    # A Rosetta shell on Apple Silicon should launch a native shell as well.
    subprocess.run(["/usr/bin/arch", "-arm64", "/bin/bash", str(script)], cwd=ROOT, check=True)


def publish(file, folder, name, content_type):
    verify_native_release()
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


def android(file, notes, channel):
    feed = SITE / "public" / channel.feed.removeprefix("/")
    sdk = Path(os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT") or
               Path.home() / "Library/Android/sdk")
    builds = [p for p in (sdk / "build-tools").iterdir() if re.fullmatch(r"\d+\.\d+\.\d+", p.name)]
    tools = max(builds, key=lambda p: tuple(map(int, p.name.split("."))))
    cert = subprocess.check_output([tools / "apksigner", "verify", "--print-certs", file], text=True)
    signers = re.findall(r"certificate SHA-256 digest: ([0-9a-f]+)", cert)
    if signers != [channel.certificate]:
        raise SystemExit("Unexpected Android signing certificate.")
    info = subprocess.check_output([tools / "aapt", "dump", "badging", file], text=True)
    pkg = re.search(r"^package: name='com\.app\.syncshot' versionCode='(\d+)' versionName='(\d+\.\d+\.\d+)'", info, re.M)
    if not pkg or "application-debuggable" in info:
        raise SystemExit("Expected a SyncShot release APK.")
    code, version = pkg.groups()
    if feed.exists() and int(code) < json.loads(feed.read_text())["versionCode"]:
        raise SystemExit("Refusing to downgrade Android feed.")
    try:
        with urlopen(f"{SITE_URL}{channel.feed}", timeout=30) as response:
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
    write_json(feed, dict(versionCode=int(code), versionName=version, url=url, sha256=digest, notes=notes))
    return url


def announce_android(channel, validate_only=False):
    expected = json.loads((SITE / "public" / channel.feed.removeprefix("/")).read_text())
    with urlopen(Request(f"{SITE_URL}{channel.feed}", headers={"Cache-Control": "no-cache"}), timeout=30) as response:
        live = json.load(response)
    if live != expected:
        raise SystemExit("Live Android update feed does not match the staged release.")
    with urlopen(f"{SITE_URL}{channel.download}", timeout=45) as response:
        if response.url != live["url"] or checksum(response) != live["sha256"]:
            raise SystemExit("Live Android installer does not match the staged release.")
    message = {
        "topic": channel.topic,
        "data": {
            "type": "app_update",
            "versionCode": str(live["versionCode"]),
            "versionName": live["versionName"],
            "notes": live.get("notes", ""),
        },
        "android": {"priority": "HIGH", "collapse_key": "syncshot-app-update", "ttl": "604800s"},
    }
    token = subprocess.check_output(["gcloud", "auth", "print-access-token"], text=True).strip()
    request = Request(
        f"https://fcm.googleapis.com/v1/projects/{PROJECT}/messages:send",
        data=json.dumps({"message": message, "validate_only": validate_only}).encode(),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    with urlopen(request, timeout=30) as response:
        name = json.load(response)["name"]
    verb = "Validated" if validate_only else "Announced"
    print(f"{verb} Android {live['versionName']} through FCM ({name}).")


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
    group.add_argument("--promote-android", action="store_true", help="Deploy Hosting, verify the live APK, and send its update push.")
    group.add_argument("--announce-android", action="store_true", help="Retry announcing an already-live Android release.")
    group.add_argument("--validate-announcement", action="store_true", help="Validate the live release and FCM request without sending it.")
    parser.add_argument("--notes", default="", help="Release notes to show in Android. Use with --android-apk.")
    parser.add_argument("--android-channel", choices=ANDROID_CHANNELS, default="current",
                        help="Use v2 or legacy only with that channel’s signing key.")
    args = parser.parse_args()
    channel = ANDROID_CHANNELS[args.android_channel]
    if args.notes and (not args.android_apk or len(args.notes.encode()) > 1000):
        parser.error("--notes requires --android-apk and must be 1000 bytes or fewer")
    if args.promote_android or args.announce_android or args.validate_announcement:
        if args.promote_android:
            subprocess.run(["firebase", "deploy", "--only", "hosting:landing", "--project", PROJECT, "--non-interactive"],
                           cwd=SITE, check=True)
        announce_android(channel, validate_only=args.validate_announcement)
        return
    if args.android_apk:
        source, url = channel.download, android(args.android_apk, args.notes.strip(), channel)
    else:
        source, url = "/download/mac", macos(args.mac_app)
    config = SITE / "firebase.json"
    data = json.loads(config.read_text())
    redirects = data["hosting"].setdefault("redirects", [])
    redirects[:] = [entry for entry in redirects if entry["source"] != source]
    redirects.append({"source": source, "destination": url, "type": 302})
    redirects.sort(key=lambda entry: entry["source"])
    write_json(config, data)
    print(f"Verified {url}.")
    if args.android_apk:
        print("Run scripts/firebase-release.py --promote-android to publish and announce the release.")
    else:
        print(f"Deploy hosting:landing to promote {source}.")


if __name__ == "__main__":
    main()
