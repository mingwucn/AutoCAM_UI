"""Run the production Module 3 smoke on a local secure origin with synthetic data."""
from argparse import ArgumentParser
import base64
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import os
from pathlib import Path
from subprocess import run
from tempfile import TemporaryDirectory

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID


def main():
    parser = ArgumentParser(description=__doc__)
    for name in ("harness", "ui-checkout", "build", "chrome", "scratch-parent", "output"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    args = parser.parse_args()
    if args.output.exists():
        parser.error("Choose a fresh output receipt.")
    host = "module3-replay.test"
    key = ec.generate_private_key(ec.SECP256R1())
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, host)])
    now = datetime.now(timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(subject).issuer_name(subject).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(minutes=1))
            .not_valid_after(now + timedelta(minutes=10)).add_extension(x509.SubjectAlternativeName([x509.DNSName(host)]),
            critical=False).sign(key, hashes.SHA256()))
    spki = key.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    pin = base64.b64encode(sha256(spki).digest()).decode("ascii")
    with TemporaryDirectory(prefix="owner-https-", dir=args.scratch_parent.resolve(strict=True)) as scratch:
        cert_path, key_path = Path(scratch) / "host.crt", Path(scratch) / "host.key"
        cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
        key_path.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                               serialization.NoEncryption()))
        env = {**os.environ, "TEMP": scratch, "TMP": scratch, "TMPDIR": scratch}
        run(["node", args.harness.resolve(strict=True), args.ui_checkout.resolve(strict=True),
             args.build.resolve(strict=True), args.chrome.resolve(strict=True), args.output.resolve(), cert_path,
             key_path, pin], check=True, timeout=120, env=env)


if __name__ == "__main__":
    main()
