"""Generate one private configuration for a Linux host with a direct IPv4 address."""
from argparse import ArgumentParser
from ipaddress import IPv4Address
from pathlib import Path
import re
import secrets

parser = ArgumentParser(description=__doc__)
parser.add_argument("domain", help="Fully qualified studio hostname, without scheme or path")
parser.add_argument("address", type=IPv4Address, help="Public IPv4 bound directly to the VPS")
args = parser.parse_args()
domain = args.domain.lower()
ip = args.address
labels = domain.split(".")
if (len(domain) > 253 or len(labels) < 2 or not labels[-1].isalpha()
        or not all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
                   for label in labels)):
    parser.error("Use a valid DNS hostname.")
if not ip.is_global or ip.is_multicast or ip.is_reserved:
    parser.error("Use a directly assigned public IPv4 address.")

folder = Path(__file__).resolve().parent / "private"
try:
    folder.mkdir(mode=0o700)
except FileExistsError:
    parser.error("Private configuration already exists. Refusing to overwrite credentials.")

# Only the deploying user can traverse this directory. The two individual
# read-only bind mounts must be readable by the different container UIDs.
def save(name, value):
    path = folder / name
    with path.open("x", encoding="ascii") as output:
        output.write(value)
    path.chmod(0o444)

turn_secret = secrets.token_hex(32)
save("caddy.env", f"STUDIO_DOMAIN={domain}\n")
save("studio.env", f"""PUBLIC_ORIGIN=https://{domain}
STUDIO_KEY={secrets.token_hex(32)}
STUN_URL=stun:{domain}:3478
TURN_URLS=turn:{domain}:3478?transport=udp,turn:{domain}:3478?transport=tcp
TURN_SECRET={turn_secret}
""")
save("turnserver.conf", f"""realm={domain}
listening-ip={ip}
relay-ip={ip}
listening-port=3478
min-port=49160
max-port=49200
static-auth-secret={turn_secret}
fingerprint
no-tls
no-tcp-relay
no-multicast-peers
no-software-attribute
user-quota=4
total-quota=32
max-bps=2500000
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=198.18.0.0-198.19.255.255
denied-peer-ip=224.0.0.0-255.255.255.255
""")
print("Configuration written to deploy/private. Keep this folder private and backed up.")
