"""Exercise a signed drag-install image and an upgrade from a Finder-style session.

python3 smoke.py <initial.dmg> <upgrade.dmg>
Requires an interactive macOS login with an unlocked user Keychain. Both images
must be built by the same signing team. All test data and installations are temporary.
"""
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from urllib.request import Request, urlopen


def run(*args, **kwargs):
    return subprocess.run(args, check=True, capture_output=True, text=True, **kwargs).stdout


def wait(read, label, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = read()
        if value:
            return value
        time.sleep(0.2)
    raise RuntimeError("Timed out waiting for " + label)


def install(image, app, mount):
    run("codesign", "--verify", "--strict", image)
    run("hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mount, image)
    try:
        source = mount / "Dev Studio.app"
        run("codesign", "--verify", "--deep", "--strict", source)
        if app.exists():
            shutil.rmtree(app)
        run("ditto", source, app)
    finally:
        run("hdiutil", "detach", mount)
    return run("plutil", "-extract", "CFBundleVersion", "raw", app / "Contents/Info.plist").strip()


def request(api, path, token=None, method="GET", data=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    req = Request(api + path, data=json.dumps(data).encode() if data is not None else None,
                  headers=headers, method=method)
    with urlopen(req, timeout=10) as response:
        return json.load(response)


class FinderLaunch:
    def __init__(self, app, profile, repository=None, auth=None):
        self.app = app
        self.profile = profile
        self.repository = repository
        self.auth = auth
        self.pid = None
        self.controller_pid = None

    def find_pid(self):
        prefix = str(self.app / "Contents/MacOS/Dev Studio") + " "
        for row in run("ps", "-axo", "pid=,command=").splitlines():
            pieces = row.strip().split(maxsplit=1)
            if len(pieces) == 2 and pieces[1].startswith(prefix) and str(self.profile) in pieces[1]:
                return int(pieces[0])
        return None

    def __enter__(self):
        args = ["open", "-gn", "-a", self.app, "--env", "PATH=/usr/bin:/bin",
                "--env", "DEVSTUDIO_AUTH_FILE=" + (str(self.auth) if self.auth else ""),
                "--args", "--local", "--no-browser", "--profile", self.profile]
        if self.repository:
            args += ["--repository", self.repository]
        record = self.profile / ".controller-ready.json"
        previous = record.read_bytes() if record.is_file() else None
        run(*args)
        try:
            self.pid = wait(self.find_pid, "the LaunchServices process")
            wait(lambda: record.is_file() and record.read_bytes() != previous, "new D0 readiness")
            self.api = json.loads(record.read_text())["receipt"]["api"]
            # The process handle used by the AppKit supervisor must belong to this test launch.
            children = run("pgrep", "-P", str(self.pid)).split()
            self.controller_pid = next(int(pid) for pid in children if "apps/desktop-macos/backend.ts local" in
                                       run("ps", "-p", pid, "-o", "command="))
            return self
        except Exception:
            self.stop()
            raise

    def interrupt_fixture(self):
        # Only crash the two processes started by this disposable test launch.
        assert self.find_pid() == self.pid
        assert str(self.controller_pid) in run("pgrep", "-P", str(self.pid)).split()
        os.kill(self.pid, signal.SIGKILL)
        os.kill(self.controller_pid, signal.SIGKILL)
        wait(lambda: self.find_pid() is None, "the interrupted launcher to exit")
        self.pid = self.controller_pid = None

    def stop(self):
        if self.pid and self.find_pid() == self.pid:
            os.kill(self.pid, signal.SIGTERM)
            wait(lambda: self.find_pid() != self.pid, "the Finder launcher to quit", 15)
        if self.controller_pid:
            try:
                os.kill(self.controller_pid, 0)
            except ProcessLookupError:
                pass
            else:
                raise RuntimeError("The owned controller process survived launcher shutdown")
        if self.pid and (self.profile / ".controller-ready.json").exists():
            raise RuntimeError("Controller ownership survived launcher shutdown")

    def __exit__(self, *unused):
        self.stop()


def smoke(initial, upgrade):
    with tempfile.TemporaryDirectory(prefix="Dev Studio installer QA ") as scratch:
        base = Path(scratch).resolve()
        app = base / "Applications/Dev Studio.app"
        app.parent.mkdir()
        mount, profile = base / "Disk", base / "profile"
        repository = base / "Café with spaces"
        repository.mkdir()
        token, marker = secrets.token_hex(24), "qa-only-" + secrets.token_hex(12)
        auth = base / "identities.json"
        auth.write_text(json.dumps([{"id": "qa-admin", "role": "admin", "token": token}]))
        auth.chmod(0o600)
        try:
            before = install(initial, app, mount)
            with FinderLaunch(app, profile, repository=repository) as local:
                ready = request(local.api, "/startup")
                assert ready["backend"] == {"os": "darwin", "arch": "arm64"}
                repos = wait(lambda: request(local.api, "/repositories"), "Finder-selected repository")
                assert any(Path(repo["path"]) == repository for repo in repos)
                with urlopen(local.api.removesuffix("/api")) as page:
                    assert page.status == 200 and b'id="root"' in page.read()
                # Suspend only this disposable backend. Hardware sleep is a separate release test.
                os.kill(local.controller_pid, signal.SIGSTOP)
                try:
                    time.sleep(1)
                finally:
                    os.kill(local.controller_pid, signal.SIGCONT)
                run("open", "-g", "-a", app)
                assert request(local.api, "/startup")["instanceId"] == ready["instanceId"]
                print("Finder launch, minimal PATH, repository folder, UI and reopen passed", flush=True)
            with FinderLaunch(app, profile, auth=auth) as local:
                request(local.api, "/settings/environments/laptop", token, "PUT",
                        {"name": "Laptop", "runtime": "native"})
                assert request(local.api, "/settings/environments/laptop/secrets/registry-token", token,
                               "PUT", {"value": marker})["set"]
                # Exercise the existing authenticated API response scrubber as proof of decryption.
                other = base / "marker-repo"
                other.mkdir()
                request(local.api, "/repositories/register", token, "POST", {"path": str(other), "name": marker})
                assert "[secret]" in [repo["name"] for repo in request(local.api, "/repositories", token)]
            ciphertext = (profile / "secrets.json").read_bytes()
            assert marker.encode() not in ciphertext
            after = install(upgrade, app, mount)
            if os.environ.get("DEVSTUDIO_RELEASE_JOURNEY") == "1":
                qa_profile = base / "journey"
                try:
                    with FinderLaunch(app, qa_profile) as installed:
                        root = Path(__file__).resolve().parents[2]
                        def exercise(script, *args):
                            subprocess.run(["node", "--import", "tsx", "scripts/" + script + ".ts",
                                            app / "Contents/Resources/studio", app / "Contents/Helpers/node", qa_profile, *args],
                                           cwd=root, check=True, timeout=360)
                        exercise("desktop-journey")
                        exercise("desktop-recovery", "cancel")
                        installed.interrupt_fixture()
                    with FinderLaunch(app, qa_profile):
                        exercise("desktop-recovery", "resume")
                finally:
                    subprocess.run(["security", "delete-generic-password", "-s", "com.devstudio.desktop.profile-key",
                                    "-a", str(qa_profile)], capture_output=True)
            assert before != after, "Supply a different bundle version for the upgrade."
            with FinderLaunch(app, profile, auth=auth) as local:
                repos = request(local.api, "/repositories", token)
                assert any(Path(repo["path"]) == repository for repo in repos)
                assert "[secret]" in [repo["name"] for repo in repos]
                assert (profile / "secrets.json").read_bytes() == ciphertext
                events = request(local.api, "/events", token)["events"]
                assert any(event["eventType"] == "settings.secret.set" for event in events)
                print(f"Upgrade {before} → {after}, ledger, Keychain decryption and controller shutdown passed", flush=True)
        finally:
            subprocess.run(["security", "delete-generic-password", "-s", "com.devstudio.desktop.profile-key",
                            "-a", str(profile)], capture_output=True)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    smoke(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())
