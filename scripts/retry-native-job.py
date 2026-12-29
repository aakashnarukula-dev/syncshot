"""Recover capacity failures without retrying tests or changing the release SHA."""
import json
import os
from pathlib import Path
import subprocess


def github(path, *, post=False):
    command = ["gh", "api", f"repos/{os.environ['GITHUB_REPOSITORY']}/{path}"]
    if post:
        subprocess.run([*command, "--method", "POST"], check=True)
    else:
        return json.loads(subprocess.check_output(command))


def recover(run, api=github):
    attempt = run["run_attempt"]
    if run["conclusion"] != "failure" or attempt not in (1, 2):
        return False
    if run["path"] == ".github/workflows/native-release.yml" and run["event"] in (
        "push", "release", "workflow_dispatch"
    ):
        name = "native"
    elif run["path"] == ".github/workflows/verify.yml" and run["event"] == "workflow_dispatch":
        name = "desktop"
    else:
        return False

    path = f"actions/runs/{run['id']}"
    jobs = api(f"{path}/attempts/{attempt}/jobs")["jobs"]
    for job in jobs:
        if (job["name"] != name or job["conclusion"] != "cancelled"
                or job.get("runner_id") or job.get("runner_name") or job.get("steps")
                or job["labels"] not in (["macos-26"], ["macos-15"])):
            continue
        job_id = job["id"]
        annotations = api(f"check-runs/{job_id}/annotations")
        if not any(a["annotation_level"] == "failure" and
                   "not acquired by runner of type hosted" in a["message"].lower()
                   for a in annotations):
            continue
        # A maintainer may already have restarted the run during this check.
        latest = api(path)
        if latest["run_attempt"] != attempt or latest["status"] != "completed":
            return False
        api(f"actions/jobs/{job_id}/rerun", post=True)
        print(f"Requested native attempt {attempt + 1}/3 for run {run['id']}.")
        return True
    return False


if __name__ == "__main__":
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    if not recover(event["workflow_run"]):
        print("No unassigned Apple Silicon job qualified for retry.")
