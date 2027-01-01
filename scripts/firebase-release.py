"""Verify locally and release directly from the MacBook Air to Firebase."""
import argparse
from dataclasses import dataclass
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import plistlib
import re
import subprocess
import tempfile
import time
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


MAC_APP = ROOT / "src-tauri/target/aarch64-apple-darwin/release/bundle/macos/SyncShot.app"
APK = ROOT / "android/app/build/outputs/apk/release/app-release.apk"


def verify_release(target=None):
    if platform.system() != "Darwin":
        raise SystemExit("Run releases on the Apple Silicon MacBook Air.")
    os.environ["JAVA_HOME"] = os.getenv("SYNCSHOT_ANDROID_JAVA_HOME",
                                        "/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home")
    command = ["/usr/bin/arch", "-arm64", "/bin/bash", str(ROOT / "scripts/check-release.sh")]
    if target == "android":
        command.append("--android-only")
    subprocess.run(command, cwd=ROOT, check=True)


def access_token():
    # Reuse the project-specific Firebase CLI login for Storage and FCM.
    # Keep the short-lived token in a pipe, never argv, a log or a file.
    cli = Path(shutil.which("firebase")).resolve()
    return subprocess.check_output(["node", "-e", """
        const auth = require(process.argv[1] + '/auth');
        const account = auth.getProjectDefaultAccount(process.cwd());
        if (!account) throw Error('Sign in with firebase login first');
        auth.setActiveAccount({}, account);
        require(process.argv[1] + '/apiv2').getAccessToken()
          .then(token => process.stdout.write(token));
    """, str(cli.parent.parent)], cwd=SITE, text=True).strip()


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
        with file.open("rb") as body:
            upload = Request(f"https://storage.googleapis.com/{BUCKET}/{quote(key)}",
                             method="PUT", data=body, headers={
                                 "Authorization": f"Bearer {access_token()}",
                                 "x-goog-if-generation-match": "0",
                                 "Content-Length": str(file.stat().st_size),
                                 "Cache-Control": "public,max-age=31536000,immutable",
                                 "Content-Type": content_type,
                                 "Content-Disposition": f'attachment; filename="{name}"',
                             })
            with urlopen(upload, timeout=180):
                pass
        with urlopen(url, timeout=45) as response:
            remote = checksum(response)
    if remote != digest:
        raise SystemExit(f"Published {name} has a different SHA-256. Choose a new version.")
    return url, digest


def inspect_android(file, channel):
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
    return pkg.groups()


def android(file, notes, channel, code, version):
    feed = SITE / "public" / channel.feed.removeprefix("/")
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
    token = access_token()
    request = Request(
        f"https://fcm.googleapis.com/v1/projects/{PROJECT}/messages:send",
        data=json.dumps({"message": message, "validate_only": validate_only}).encode(),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    with urlopen(request, timeout=30) as response:
        name = json.load(response)["name"]
    verb = "Validated" if validate_only else "Announced"
    print(f"{verb} Android {live['versionName']} through FCM ({name}).")


def inspect_mac(bundle):
    with (bundle / "Contents/Info.plist").open("rb") as stream:
        info = plistlib.load(stream)
    version = info["CFBundleShortVersionString"]
    if bundle.name != "SyncShot.app" or info["CFBundleIdentifier"] != "com.aakashnarukula.syncshot" or not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise SystemExit("Expected a versioned SyncShot.app.")
    subprocess.run(["codesign", "--verify", "--deep", "--strict", bundle], check=True)
    binary = bundle / "Contents/MacOS" / info["CFBundleExecutable"]
    if subprocess.check_output(["lipo", "-archs", binary], text=True).strip() != "arm64":
        raise SystemExit("Expected the Apple Silicon build.")
    if version != json.loads((ROOT / "package.json").read_text())["version"]:
        raise SystemExit("Built Mac version does not match package.json.")
    return version


def macos(bundle, version):
    with tempfile.TemporaryDirectory() as directory:
        name = f"SyncShot-macOS-{version}-Apple-Silicon.zip"
        archive = Path(directory) / name
        subprocess.run(["ditto", "-c", "-k", "--sequesterRsrc", "--keepParent", bundle, archive], check=True)
        return publish(archive, "macos", name, "application/zip")


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n")


def verify_download(path, url, digest, previous_url=None):
    # Firebase can report success while an edge still serves the old 302.
    # Check the public path as-is. Never retry unknown redirects or bad bytes.
    for delay in (0, 1, 2, 4, 8, 15, 30):
        if delay:
            time.sleep(delay)
        with urlopen(Request(SITE_URL + path, headers={"Cache-Control": "no-cache"}), timeout=90) as response:
            if previous_url and response.url == previous_url and previous_url != url:
                continue
            if response.url != url or checksum(response) != digest:
                raise SystemExit(f"Live {path} does not match the verified installer.")
            return
    raise SystemExit(f"Live {path} still serves the previous installer after deployment.")


def check_live_config(redirects, new_mac_version):
    # Hosting promotes every redirect and feed together. Never silently revert
    # another channel if a different release has gone live since checkout.
    for channel in ANDROID_CHANNELS.values():
        feed = json.loads((SITE / "public" / channel.feed[1:]).read_text())
        with urlopen(Request(SITE_URL + channel.feed, headers={"Cache-Control": "no-cache"}), timeout=30) as response:
            if json.load(response) != feed or redirects[channel.download]["destination"] != feed["url"]:
                raise SystemExit(f"Reconcile {channel.feed} with the live Android release first.")
    current = redirects["/download/mac"]["destination"]
    with urlopen(SITE_URL + "/download/mac", timeout=45) as response:
        if response.url != current:
            raise SystemExit("Reconcile the live Mac redirect before deploying.")
    match = re.search(r"SyncShot-macOS-(\d+\.\d+\.\d+)-Apple-Silicon\.zip", current)
    if new_mac_version and (not match or tuple(map(int, new_mac_version.split("."))) <=
                            tuple(map(int, match[1].split(".")))):
        raise SystemExit("Increase the Mac version before releasing.")


def release(target, channel, notes):
    verify_release(target)
    version = inspect_mac(MAC_APP) if target != "android" else None
    code, android_version = inspect_android(APK, channel)
    if target == "check":
        print(f"Verified local Mac {version} and Android {android_version}.")
        return

    config = SITE / "firebase.json"
    data = json.loads(config.read_text())
    redirects = {r["source"]: r for r in data["hosting"]["redirects"]}
    ship_mac = target in ("mac", "both")
    ship_android = target in ("android", "both")
    check_live_config(redirects, version if ship_mac else None)
    if ship_mac:
        previous_mac_url = redirects["/download/mac"]["destination"]
        mac_url, mac_digest = macos(MAC_APP, version)
        redirects["/download/mac"]["destination"] = mac_url
    if ship_android:
        redirects[channel.download]["destination"] = android(APK, notes, channel, code, android_version)
    write_json(config, data)
    subprocess.run(["firebase", "deploy", "--only", "hosting:landing", "--project", PROJECT, "--non-interactive"],
                   cwd=SITE, check=True)
    if ship_mac:
        verify_download("/download/mac", mac_url, mac_digest, previous_mac_url)
    if ship_android:
        announce_android(channel)
    print(f"Verified {target} release at {SITE_URL}.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("target", nargs="?", choices=["check", "mac", "android", "both"])
    group.add_argument("--announce-android", action="store_true", help="Retry an already-live announcement.")
    group.add_argument("--validate-announcement", action="store_true", help="Validate without sending an alert.")
    parser.add_argument("--notes", default="", help="Android release notes")
    parser.add_argument("--android-channel", choices=ANDROID_CHANNELS, default="current")
    args = parser.parse_args()
    channel = ANDROID_CHANNELS[args.android_channel]
    if args.notes and (args.target not in ("android", "both") or len(args.notes.encode()) > 1000):
        parser.error("--notes requires android or both and must be 1000 bytes or fewer")
    if args.announce_android or args.validate_announcement:
        announce_android(channel, validate_only=args.validate_announcement)
    else:
        with Path(__file__).open() as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                parser.error("Another SyncShot release is already running.")
            release(args.target, channel, args.notes.strip())


if __name__ == "__main__":
    main()
