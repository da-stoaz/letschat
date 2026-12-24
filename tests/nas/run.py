"""Moves MinIO's files to a real NFS share with the production Compose files.

Run with: python3 tests/nas/run.py (Docker required; Linux needs the nfs and nfsd
kernel modules). Uses its own Compose project and containers, never an existing stack.
"""
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
BASE, NAS = "docker-compose.prod.base.yml", "docker-compose.prod.nas.yml"
SERVICES = ("minio", "minio-init", "files-to-nas")
project = "letschat-nas-" + secrets.token_hex(4)
server = project + "-server"


def run(*args, ok=True, timeout=180, **kwargs):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout, **kwargs)
    if ok and result.returncode:
        raise RuntimeError(f"{' '.join(args)[:200]}\n{result.stdout}{result.stderr}")
    return result


def render(files, track="tunnel", **env):
    """The production Compose files as an operator's `docker compose` sees them."""
    clean = {key: value for key, value in os.environ.items() if not key.startswith(("NAS_", "COMPOSE_"))}
    args = ["docker", "compose", "--env-file", str(ROOT / f".env.production.{track}.example"), "-p", project]
    for name in files:
        args += ["-f", str(ROOT / name)]
    return run(*args, "config", "--format", "json", ok=False, env={**clean, **env})


def check_merge():
    """The overlay works behind every track and refuses to start half-configured."""
    nas = {"NAS_HOST": "192.0.2.1", "NAS_PATH": "/share"}
    for track, files in (("caddy", [BASE, "docker-compose.prod.caddy.yml", NAS]),
                         ("tunnel", [BASE, "docker-compose.prod.tunnel.yml", NAS]),
                         ("tunnel", [BASE, NAS])):
        config = json.loads(render(files, track, **nas).stdout)
        mounts = [(volume["source"], volume["target"]) for volume in config["services"]["minio"]["volumes"]]
        assert mounts == [("minio_nas", "/data")], mounts
        # A changed core-api would be recreated, and stay down until the copy is done.
        base = json.loads(render(files[:-1], track).stdout)["services"]
        changed = {name for name, service in config["services"].items() if service != base.get(name)}
        assert changed == {"minio", "minio-init", "files-to-nas"}, changed
    for missing in nas:
        result = render([BASE, NAS], **{key: value for key, value in nas.items() if key != missing})
        assert result.returncode and f"Set {missing}" in result.stderr, result.stderr


def main():
    check_merge()
    run("docker", "build", "-t", "letschat-test-nas", str(ROOT / "tests/nas"))
    with tempfile.TemporaryDirectory(prefix=project) as folder:
        def compose(files, *command, ok=True, **env):
            """Runs only the file services, without fixed container names and host ports."""
            config = json.loads(render(files, **env).stdout)
            config["services"] = {name: service for name, service in config["services"].items() if name in SERVICES}
            for service in config["services"].values():
                service.pop("container_name", None)
                service.pop("ports", None)
                service["networks"] = {"default": None}
            path = Path(folder, "compose.json")
            path.write_text(json.dumps(config))
            return run("docker", "compose", "-p", project, "-f", str(path), *command, ok=ok)

        minio = json.loads(render([BASE]).stdout)["services"]
        key, secret = (minio["minio"]["environment"][f"MINIO_ROOT_{name}"] for name in ("USER", "PASSWORD"))

        def mc(command, **kwargs):
            return run("docker", "run", "--rm", "--network", project + "_default", "--entrypoint", "/bin/sh",
                       minio["minio-init"]["image"], "-ec",
                       f"for i in $(seq 60); do mc alias set s http://minio:44390 {key} {secret} >/dev/null 2>&1 && break; sleep 1; done; "
                       + command, **kwargs).stdout

        def on_nas(command):
            return run("docker", "exec", server, "sh", "-ec", command).stdout

        try:
            run("docker", "run", "-d", "--privileged", "--name", server, "-v", "/export", "letschat-test-nas")
            for _ in range(30):
                if run("docker", "exec", server, "rpcinfo", "-t", "127.0.0.1", "100005", "3", ok=False).returncode == 0:
                    break
                time.sleep(1)
            else:
                raise RuntimeError(run("docker", "logs", server).stderr)
            host = run("docker", "inspect", "-f", "{{.NetworkSettings.Networks.bridge.IPAddress}}", server).stdout.strip()
            share = {"NAS_HOST": host, "NAS_PATH": "/export/letschat"}

            compose([BASE], "up", "-d")
            mc("mc mb --ignore-existing s/letschat-files; echo old | mc pipe s/letschat-files/a/old.txt")

            # Started on its own, the copy would miss uploads made meanwhile.
            compose([BASE, NAS], "up", "files-to-nas", ok=False, **share)
            assert "MinIO is still running" in compose([BASE, NAS], "logs", "files-to-nas", **share).stdout
            assert mc("mc cat s/letschat-files/a/old.txt") == "old\n"
            assert on_nas("ls -A /export/letschat") == ""
            compose([BASE, NAS], "rm", "-f", "files-to-nas", **share)
            run("docker", "volume", "rm", project + "_minio_nas")
            print("Refuses to copy while MinIO is running ✓")

            # MinIO would show every folder of a share that is in use as a bucket.
            used = {**share, "NAS_PATH": "/export/used"}
            result = compose([BASE, NAS], "up", "-d", ok=False, **used)
            assert result.returncode
            assert "other files in it" in compose([BASE, NAS], "logs", "files-to-nas", **used).stdout
            assert on_nas("ls -A /export/used") == "photo.jpg\n"
            print("Refuses a folder that is in use and leaves it alone ✓")

            # Taking the file out of COMPOSE_FILE goes back to the local volume.
            compose([BASE], "up", "-d", "--remove-orphans")
            assert mc("mc cat s/letschat-files/a/old.txt") == "old\n"
            # New NAS settings need a new Docker volume. Removing the old one must not touch the NAS.
            run("docker", "volume", "rm", project + "_minio_nas")
            assert on_nas("cat /export/used/photo.jpg") == "holiday\n"
            print("Goes back to the local files ✓")

            assert "nas" not in mc("mc tag list --json s/letschat-files || true")

            # A copy that was interrupted continues.
            on_nas("touch /export/letschat/.letschat-copying; mkdir /export/letschat/letschat-files; chown -R 977:988 /export/letschat")
            compose([BASE, NAS], "up", "-d", **share)
            assert mc("mc cat s/letschat-files/a/old.txt") == "old\n"
            mc("echo new | mc pipe s/letschat-files/new.txt; head -c 40000000 /dev/urandom > /tmp/big; "
               "mc cp /tmp/big s/letschat-files/big; [ \"$(mc cat s/letschat-files/big | sha256sum)\" = \"$(sha256sum < /tmp/big)\" ]")
            assert "new.txt" in on_nas("ls /export/letschat/letschat-files")
            print("Old files are copied, new ones land on the NAS ✓")

            # The admin dashboard reads the address from this tag.
            mc(f"for i in $(seq 30); do case \"$(mc tag list s/letschat-files 2>/dev/null)\" in *{host}*) exit 0;; esac; sleep 1; done; exit 1")
            print("The bucket says which NAS it is on ✓")

            compose([BASE, NAS], "down", **share)
            compose([BASE, NAS], "up", "-d", **share)
            assert mc("mc cat s/letschat-files/a/old.txt s/letschat-files/new.txt") == "old\nnew\n"
            assert "Copying" not in compose([BASE, NAS], "logs", "files-to-nas", **share).stdout
            print("Later starts do not copy again ✓")

            # Uploads wait for a NAS that is away and finish once it is back.
            on_nas("rpc.nfsd 0")
            upload = subprocess.Popen(["docker", "run", "--rm", "--network", project + "_default", "--entrypoint", "/bin/sh",
                                       minio["minio-init"]["image"], "-ec",
                                       f"export MC_HOST_s=http://{key}:{secret}@minio:44390; echo late | mc pipe s/letschat-files/late.txt"])
            time.sleep(8)
            assert upload.poll() is None, "The upload did not wait for the NAS"
            on_nas("rpc.nfsd 4")
            assert upload.wait(timeout=120) == 0
            assert mc("mc cat s/letschat-files/late.txt") == "late\n"
            print("Uploads survive a NAS that drops out ✓")
        finally:
            # The share must be reachable to unmount it, so the server goes last.
            run("docker", "exec", server, "rpc.nfsd", "4", ok=False)
            compose([BASE, NAS], "down", "-v", ok=False, NAS_HOST="unused", NAS_PATH="/unused")
            run("docker", "stop", server, ok=False)
            run("docker", "rm", "-v", server, ok=False)


if __name__ == "__main__":
    main()
