# Files on a NAS

Run `python3 tests/nas/run.py` with Docker. On Linux, load the kernel modules
first: `sudo modprobe -a nfs nfsd`. The test starts a throwaway NFS server that
maps every user to one account, as home NAS systems do, and runs MinIO from the
production Compose files with `docker-compose.prod.nas.yml` in its own project.
It never touches an existing stack.

It covers:

- The overlay merging behind the Caddy, tunnel and base-only setups, and a clear
  error when `NAS_HOST` or `NAS_PATH` is missing.
- Copying existing files on the first start, once, and continuing an interrupted copy.
- Refusing to copy while MinIO runs, and refusing a folder that holds other files.
- Going back to the local volume, and removing the Docker volume without
  touching the files on the NAS.
- An upload that waits while the NAS is away and finishes when it returns.
