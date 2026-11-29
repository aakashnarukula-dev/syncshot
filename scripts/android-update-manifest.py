"""Write the update feed for a signed APK produced by the release variant."""
import argparse
import hashlib
import json
import re
from pathlib import Path
from urllib.parse import quote


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk", type=Path)
    parser.add_argument("metadata", type=Path)
    parser.add_argument("tag")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    metadata = json.loads(args.metadata.read_text())
    if metadata["applicationId"] != "com.app.syncshot" or metadata["variantName"] != "release":
        parser.error("Expected SyncShot release metadata")
    element, = metadata["elements"]
    version = element["versionName"]
    if args.apk.name != f"SyncShot-Android-{version}.apk" or not re.fullmatch(r"[A-Za-z0-9._-]+", args.tag):
        parser.error("APK name or release tag does not match the release")
    compiled = args.metadata.parent / element["outputFile"]
    digest = hashlib.sha256(args.apk.read_bytes()).hexdigest()
    if digest != hashlib.sha256(compiled.read_bytes()).hexdigest():
        parser.error("Published APK differs from the Gradle release output")
    url = f"https://github.com/aakashnarukula-dev/syncshot/releases/download/{quote(args.tag)}/{quote(args.apk.name)}"
    manifest = dict(versionCode=element["versionCode"], versionName=version, url=url, sha256=digest)
    args.output.write_text(json.dumps(manifest, indent=2) + "\n")


if __name__ == "__main__":
    main()
