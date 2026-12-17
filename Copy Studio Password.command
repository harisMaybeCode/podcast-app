#!/bin/zsh
set -eu
passwordFile="$HOME/Library/Application Support/GAH Studio/host-password.txt"
if [[ ! -f "$passwordFile" || ! -O "$passwordFile" || -L "$passwordFile" ]] ||
   [[ "$(/usr/bin/stat -f '%Lp' "$passwordFile")" != 600 ]] ||
   ! /usr/bin/grep -Eq '^[a-z]+-[a-z]+-[a-z]+[0-9]{2}$' "$passwordFile"; then
  echo 'The private studio password is missing or has unexpected permissions.'
  exit 1
fi
/usr/bin/head -n 1 "$passwordFile" | /usr/bin/tr -d '\n' | /usr/bin/pbcopy
echo 'Password copied. Choose Sign in under the guest form and paste it into Password.'
echo 'Share only the guest link with your guest.'
