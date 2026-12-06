#!/bin/sh
# Start Alfred. First, as root, a firewall for this container: Alfred may reach the
# public internet (packages, documentation) and alfred-gate, and answer Dan's relay,
# but can never open a connection to the server itself, the Docker networks (Dan's
# brain, memory, browser), the host's other sites, the cloud metadata service or the
# tailnet. If the firewall cannot be set, Alfred does not start. Then everything runs
# as the `alfred` user with no capabilities.
set -eu

ipt=iptables
ip6t=ip6tables
if ! iptables -S OUTPUT >/dev/null 2>&1; then ipt=iptables-legacy; ip6t=ip6tables-legacy; fi

gate_host="$(echo "${ALFRED_GATE_URL:-http://alfred-gate:8795}" | sed -E 's#^[a-z]+://([^:/]+).*#\1#')"
gate_ip=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  gate_ip="$(getent hosts "$gate_host" | awk '{print $1; exit}')" && [ -n "$gate_ip" ] && break
  sleep 2
done
[ -n "$gate_ip" ] || { echo "alfred: cannot find $gate_host; not starting"; exit 1; }

$ipt -F OUTPUT
$ipt -A OUTPUT -o lo -j ACCEPT
$ipt -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
$ipt -A OUTPUT -d "$gate_ip" -p tcp --dport 8795 -j ACCEPT
for net in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 \
           192.0.0.0/24 192.168.0.0/16 198.18.0.0/15 224.0.0.0/3; do
  $ipt -A OUTPUT -d "$net" -j REJECT
done
if $ip6t -F OUTPUT 2>/dev/null; then
  $ip6t -A OUTPUT -o lo -j ACCEPT
  $ip6t -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  $ip6t -A OUTPUT ! -d 2000::/3 -j REJECT
fi
$ipt -C OUTPUT -d 172.16.0.0/12 -j REJECT
echo "alfred firewall: on (gate $gate_ip:8795 allowed; private, Docker and tailnet ranges refused)"

mkdir -p /work/dsh /work/jobs /work/home /work/cache
# Only what is not his yet: the caches hold many files, and a full chown on every start would be slow.
find /work -xdev ! -user alfred -exec chown -h alfred:alfred {} +

exec setpriv --reuid=alfred --regid=alfred --init-groups --inh-caps=-all --bounding-set=-all --no-new-privs -- \
  env HOME=/work/home /usr/local/bin/alfred-start
