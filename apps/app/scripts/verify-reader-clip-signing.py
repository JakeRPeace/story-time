"""Check an already signed Debug .app pair without printing entitlements or identifiers."""
import plistlib
import subprocess
import sys
from pathlib import Path


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def signed_entitlements(bundle):
    require(bundle.is_dir(), "Missing signed app or embedded Clip.")
    subprocess.run(["codesign", "--verify", "--strict", str(bundle)], check=True)
    result = subprocess.run(
        ["codesign", "--display", "--entitlements", ":-", str(bundle)],
        check=True, capture_output=True,
    )
    values = plistlib.loads(result.stdout)
    require("appclips:story.peaces.lol" in values.get("com.apple.developer.associated-domains", []),
            "Missing App Clip domain.")
    return values


def verify(host_path):
    host = signed_entitlements(host_path)
    clip = signed_entitlements(host_path / "AppClips" / "ReaderClip.app")
    parent_id = host.get("application-identifier", "")
    clip_id = clip.get("application-identifier", "")
    require(parent_id.endswith(".com.alipeace.familystory"), "Unexpected parent identifier.")
    require(clip_id == parent_id + ".ReaderClip", "Unexpected Clip identifier or signing prefix.")
    require(clip.get("com.apple.developer.on-demand-install-capable") is True,
            "Clip is missing the on-demand-install-capable entitlement.")
    require(clip.get("com.apple.developer.parent-application-identifiers") == [parent_id],
            "Clip is missing the matching parent entitlement.")
    require(host.get("com.apple.developer.associated-appclip-app-identifiers") == [clip_id],
            "Host is missing the matching Clip entitlement.")
    print("Embedded Reader Clip signatures, domain and parent relationship verified.")


if __name__ == "__main__":
    require(len(sys.argv) == 2, "Pass the signed iPhone Storytime.app directory.")
    verify(Path(sys.argv[1]))
