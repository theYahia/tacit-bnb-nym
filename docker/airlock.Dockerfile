# Reproducible OS-Level Kernel Airlock Container for Tacit x Nym Egress Proof.
# Installs iptables inside an isolated container namespace (--cap-add=NET_ADMIN)
# to physically REJECT all clearnet packets to BSC97 RPC / opBNB RPC / ipify
# at the Linux kernel level while verifying live Nym mixnet traffic still passes.
FROM mcr.microsoft.com/playwright:v1.57.0-noble

RUN apt-get update \
  && apt-get install -y --no-install-recommends iptables iproute2 dnsutils ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace
