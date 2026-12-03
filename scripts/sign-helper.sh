#!/usr/bin/env bash
# Create (once) a self-signed code-signing identity and sign .bin/dudu-boot with it.
#
# Why: TCC records a "designated requirement" (DR) per Full Disk Access entry.
#   - Ad-hoc signature  -> DR is `cdhash H"..."`      -> ANY rebuild breaks the grant.
#   - Self-signed cert  -> DR is `identifier + cert`  -> rebuilds keep working forever.
#
# The certificate does not need to be trusted by the system: codesign only needs the
# private key, and TCC evaluates the stored DR against the binary's signature.
#
#   ./scripts/sign-helper.sh          # idempotent: create identity if missing, then sign
#   ./scripts/sign-helper.sh init     # only create the identity
#   ./scripts/sign-helper.sh show     # print current signature + designated requirement
#
# Identity lives outside the repo so moving/cloning dudu keeps the grant intact.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HELPER_BIN="${ROOT_DIR}/.bin/dudu-boot"
IDENTITY="dudu-boot-signer"
BUNDLE_ID="ci.dudu.boot"

STATE_DIR="${DUDU_SIGNING_DIR:-$HOME/Library/Application Support/dudu/signing}"
KEYCHAIN="${STATE_DIR}/dudu-signing.keychain-db"
PASSWORD_FILE="${STATE_DIR}/keychain-password"
CERT="${STATE_DIR}/cert.pem"
KEY="${STATE_DIR}/key.pem"
P12="${STATE_DIR}/identity.p12"
P12_PASS="dudu-signing-export"

log() { printf '[sign] %s\n' "$*"; }
die() {
  printf '[sign] ERROR: %s\n' "$*" >&2
  exit 1
}

keychain_password() {
  if [[ -f "$PASSWORD_FILE" ]]; then
    cat "$PASSWORD_FILE"
    return
  fi
  mkdir -p "$STATE_DIR"
  openssl rand -hex 24 > "$PASSWORD_FILE"
  chmod 600 "$PASSWORD_FILE"
  cat "$PASSWORD_FILE"
}

identity_exists() {
  [[ -f "$KEYCHAIN" ]] || return 1
  security find-identity -p codesigning "$KEYCHAIN" 2>/dev/null | grep -q "$IDENTITY"
}

create_identity() {
  command -v openssl >/dev/null 2>&1 || die "openssl not found"
  mkdir -p "$STATE_DIR"
  chmod 700 "$STATE_DIR"

  if [[ ! -f "$CERT" || ! -f "$KEY" ]]; then
    log "generating self-signed code-signing certificate (10 years)"
    openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 \
      -keyout "$KEY" -out "$CERT" -subj "/CN=${IDENTITY}" \
      -addext "keyUsage=critical,digitalSignature" \
      -addext "extendedKeyUsage=critical,codeSigning" >/dev/null 2>&1 \
      || die "openssl req failed"
    chmod 600 "$KEY"
  fi

  # macOS Security.framework rejects OpenSSL 3's AES/SHA256 PKCS#12 MACs; -legacy
  # produces the RC2/3DES+SHA1 form it accepts.
  if ! openssl pkcs12 -export -legacy -inkey "$KEY" -in "$CERT" -out "$P12" \
      -passout "pass:${P12_PASS}" >/dev/null 2>&1; then
    openssl pkcs12 -export -inkey "$KEY" -in "$CERT" -out "$P12" \
      -passout "pass:${P12_PASS}" >/dev/null 2>&1 || die "openssl pkcs12 export failed"
  fi
  chmod 600 "$P12"

  local pw
  pw="$(keychain_password)"
  if [[ ! -f "$KEYCHAIN" ]]; then
    log "creating dedicated keychain ${KEYCHAIN}"
    security create-keychain -p "$pw" "$KEYCHAIN" >/dev/null
  fi
  security unlock-keychain -p "$pw" "$KEYCHAIN"
  security import "$P12" -k "$KEYCHAIN" -P "$P12_PASS" -T /usr/bin/codesign -A >/dev/null 2>&1 \
    || die "security import failed"
  # Non-interactive signing: allow codesign to use the key without a GUI prompt.
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$pw" "$KEYCHAIN" >/dev/null 2>&1 \
    || die "security set-key-partition-list failed"
  security lock-keychain "$KEYCHAIN" 2>/dev/null || true

  rm -f "$P12"
  log "identity '${IDENTITY}' ready (cert: ${CERT})"
}

sign_helper() {
  [[ -f "$HELPER_BIN" ]] || die "${HELPER_BIN} missing; run ./scripts/launchd.sh install (it builds it)"
  local pw
  pw="$(keychain_password)"
  security unlock-keychain -p "$pw" "$KEYCHAIN"
  codesign --force --keychain "$KEYCHAIN" --sign "$IDENTITY" --identifier "$BUNDLE_ID" "$HELPER_BIN" >/dev/null
  security lock-keychain "$KEYCHAIN" 2>/dev/null || true
  log "signed ${HELPER_BIN} with '${IDENTITY}'"
  show
}

show() {
  [[ -f "$HELPER_BIN" ]] || die "${HELPER_BIN} missing"
  local auth dr
  auth="$(codesign -dv "$HELPER_BIN" 2>&1 | grep -E '^(Authority|Signature|Identifier)=' | tr '\n' ' ' || true)"
  dr="$(codesign -d -r- "$HELPER_BIN" 2>&1 | grep '^designated' | sed 's/^designated => //' || true)"
  printf '  identity: %s\n' "${auth:-<unsigned>}"
  printf '  DR:       %s\n' "${dr:-<none: ad-hoc binaries have no stable requirement>}"
  if [[ "$dr" == *"cdhash"* ]]; then
    printf '  WARNING:  cdhash-based DR -> the Full Disk Access grant breaks on every rebuild.\n'
  fi
}

case "${1:-sign}" in
  init)
    create_identity
    ;;
  sign)
    identity_exists || create_identity
    sign_helper
    ;;
  show)
    show
    ;;
  *)
    echo "usage: $(basename "$0") [sign|init|show]" >&2
    exit 1
    ;;
esac
