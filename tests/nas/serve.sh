set -e
mkdir -p /export/letschat /export/used
echo holiday > /export/used/photo.jpg
chown -R 977:988 /export
mountpoint -q /proc/fs/nfsd || mount -t nfsd nfsd /proc/fs/nfsd
rpcbind -w
exportfs -ra
rpc.nfsd 4
# The kernel's NFS threads sign off at rpcbind. If that is already gone, the
# container hangs on exit for minutes.
trap 'rpc.nfsd 0; exit 0' TERM
rpc.mountd -F &
wait
