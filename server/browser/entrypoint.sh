#!/bin/sh
# Start Dan's browser. First a firewall for this container's own network: the
# browser may reach the public internet, and answer the relay, but can never
# open a connection to the server itself, the Docker network, the host's other
# sites, the cloud metadata service or the tailnet. If the firewall cannot be
# set, the browser does not start.
set -eu

ipt=iptables
ip6t=ip6tables
if ! iptables -S OUTPUT >/dev/null 2>&1; then ipt=iptables-legacy; ip6t=ip6tables-legacy; fi

$ipt -F OUTPUT
$ipt -A OUTPUT -o lo -j ACCEPT
# Answers on connections that others opened to us (the relay calling the browser).
$ipt -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
for net in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 \
           192.0.0.0/24 192.168.0.0/16 198.18.0.0/15 224.0.0.0/3; do
  $ipt -A OUTPUT -d "$net" -j REJECT
done
if $ip6t -F OUTPUT 2>/dev/null; then
  $ip6t -A OUTPUT -o lo -j ACCEPT
  $ip6t -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  # Only global unicast IPv6 (2000::/3) is the public internet.
  $ip6t -A OUTPUT ! -d 2000::/3 -j REJECT
  ip6="on"
else
  ip6="off (no IPv6 here)"
fi
$ipt -C OUTPUT -d 172.16.0.0/12 -j REJECT
echo "browser firewall: on (IPv4 private ranges refused, IPv6 $ip6)"

mkdir -p /tmp/browser-out
chown browser:browser /tmp/browser-out
cd /tmp/browser-out
exec setpriv --reuid=browser --regid=browser --init-groups --inh-caps=-all --bounding-set=-all --no-new-privs -- \
  env HOME=/home/browser node /opt/browser/node_modules/@playwright/mcp/cli.js \
    --headless --isolated --browser chromium \
    --no-sandbox \
    --host 0.0.0.0 --port 8931 --allowed-hosts "${BROWSER_ALLOWED_HOSTS:-browser,browser:8931,127.0.0.1:8931,localhost:8931}" \
    --viewport-size 1280x800 \
    --idle-timeout "${BROWSER_IDLE_MS:-300000}" \
    --timeout-navigation 30000 \
    --block-service-workers --no-webmcp --codegen none \
    --output-dir /tmp/browser-out --output-max-size 50000000 \
    "$@"
