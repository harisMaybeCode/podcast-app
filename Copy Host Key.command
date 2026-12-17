#!/bin/zsh
set -eu
keyfile="$HOME/Library/Application Support/GAH Studio/host-key"
if [[ ! -f "$keyfile" || ! -O "$keyfile" || -L "$keyfile" ]] ||
   [[ "$(/usr/bin/stat -f '%Lp' "$keyfile")" != 600 ]] ||
   ! /usr/bin/grep -Eq '^[0-9a-f]{64}$' "$keyfile" ||
   [[ "$(/usr/bin/stat -f '%z' "$keyfile")" != 64 ]]; then
  echo 'The private host key is missing or has unexpected permissions.'
  exit 1
fi
/usr/bin/pbcopy < "$keyfile"
echo 'Host key copied. Paste it only into Host key on your own secure studio site.'
echo 'Copy the guest invitation from the studio before sharing anything with your guest.'
