# Kado's egress proxy: Squid with the allowlist the coordinator renders.
# Built for worker pools by the CDK app (infra/cdk/src/egress.ts) and
# on laptops as kado-egress:local, next to the worker container:
#   docker build -t kado-egress:local infra/egress
#
# Squid comes from Debian's own package, held to the 5.7 series bookworm
# ships and its security updates. The CDK app passes the week as
# KADO_REFRESH, so the first deploy of each week rebuilds this layer and
# picks those up, and the egress-image workflow scans it for CVEs. It runs
# as Debian's `proxy` user, never root, caches nothing, and only listens on
# 3128. curl and jq fetch the rules from S3 with the task role.
# Built-in BuildKit frontend is used intentionally (no `# syntax=docker/dockerfile:1`)
# so builds never pull `docker.io/docker/dockerfile:1` from Docker Hub.
ARG DEBIAN_IMAGE=public.ecr.aws/docker/library/debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
FROM ${DEBIAN_IMAGE}
ARG SQUID_VERSION=5.7-2+deb12u*
ARG KADO_REFRESH=local
RUN rm -f /etc/apt/apt.conf.d/docker-clean \
 && printf 'Binary::apt::APT::Keep-Downloaded-Packages "true";\n' > /etc/apt/apt.conf.d/keep-cache
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    echo "refresh ${KADO_REFRESH}" \
 && apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && apt-get install -y --no-install-recommends \
      "squid=${SQUID_VERSION}" "squid-common=${SQUID_VERSION}" \
      ca-certificates curl jq \
 && install -d -o proxy -g proxy -m 0750 /var/lib/kado-egress /run/kado-egress
COPY squid.conf /etc/squid/squid.conf
COPY ERR_KADO_EGRESS /usr/share/squid/errors/en/ERR_KADO_EGRESS
COPY --chmod=0755 entrypoint.sh /usr/local/bin/kado-egress
USER proxy
EXPOSE 3128
ENTRYPOINT ["/usr/local/bin/kado-egress"]
