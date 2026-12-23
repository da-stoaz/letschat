# Throwaway NFS server that behaves like a home NAS: every client user is mapped
# to one account ("all squash", UniFi's default). Used only by run.py.
FROM alpine:3.22
RUN apk add --no-cache nfs-utils
COPY exports /etc/exports
COPY serve.sh /serve.sh
CMD ["sh", "/serve.sh"]
