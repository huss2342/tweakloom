"""Choose a patch version from the last published app, including missed pushes."""

import re
import subprocess
import sys


VERSION = re.compile(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")
APP_INPUTS = (
    "apps", "src", "tools", "build.cmd", "library-contract.json", "pyproject.toml", "LICENSE",
    ":(exclude)apps/*/tests/**",
)


def validate(tag):
    if len(tag) > 32 or not VERSION.fullmatch(tag):
        raise ValueError("Expected a version such as v0.2.0")
    return tag


def automatic_tag(latest, commit, current_main):
    if not re.fullmatch("[0-9a-f]{40}", commit) or not re.fullmatch("[0-9a-f]{40}", current_main):
        raise ValueError("Expected full commit IDs")
    if current_main != commit:
        return ""
    base = f"refs/tags/{validate(latest)}"
    subprocess.run(["git", "merge-base", "--is-ancestor", base, commit], check=True)
    diff = subprocess.run(["git", "diff", "--quiet", base, commit, "--", *APP_INPUTS])
    if diff.returncode == 0:
        return ""
    if diff.returncode != 1:
        diff.check_returncode()
    prefix, patch = latest.rsplit(".", 1)
    candidate = validate(f"{prefix}.{int(patch) + 1}")
    if subprocess.check_output(["git", "tag", "--list", candidate]):
        raise ValueError(f"Tag {candidate} already exists. Resolve the conflict before releasing.")
    return candidate


if __name__ == "__main__":
    if len(sys.argv) == 2:
        print(validate(sys.argv[1]))
    else:
        print(automatic_tag(*sys.argv[1:]))
