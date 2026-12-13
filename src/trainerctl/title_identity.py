"""Durable local aliases for catalog titles.

``owners`` and ``legacy_attachments`` belonged to the retired owner projects
(Labs/). They are still read and written unchanged, so their aliases stay
reserved and an existing registry keeps loading."""
from dataclasses import dataclass, field
import json
from pathlib import Path
import re

from .catalog_publication import _present, _read_object
from .files import atomic_write_utf8
from .manifests import GAME_ID_RE


IDENTITY_VERSION = 1
MAX_IDENTITY_BYTES = 16 << 20
REFERENCE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
IDENTITY_REPAIR = ("catalog title identity is ambiguous; preserve the files and restore a verified "
                   "predecessor or select a fresh catalog baseline")


class TitleIdentityError(ValueError):
    pass


def identity_path(root: Path) -> Path:
    return root / ".workbench" / "title-identities" / "registry.json"


@dataclass
class TitleIdentities:
    references: dict[str, str] = field(default_factory=dict)
    owners: dict[str, str] = field(default_factory=dict)
    legacy_attachments: dict[str, str | None] = field(default_factory=dict)

    @classmethod
    def load(cls, root: Path) -> "TitleIdentities | None":
        path = identity_path(root)
        if not _present(path):
            return None
        doc = _read_object(path, MAX_IDENTITY_BYTES, IDENTITY_REPAIR)
        if set(doc) != {"version", "references", "owners", "legacy_attachments"} or (
                type(doc["version"]) is not int or doc["version"] != IDENTITY_VERSION):
            raise TitleIdentityError(IDENTITY_REPAIR)
        references, owners, legacy = doc["references"], doc["owners"], doc["legacy_attachments"]
        for section, key_pattern in ((references, REFERENCE_ID), (owners, GAME_ID_RE)):
            if type(section) is not dict or any(not key_pattern.fullmatch(key) or type(alias) is not str
                                                or not GAME_ID_RE.fullmatch(alias)
                                                for key, alias in section.items()):
                raise TitleIdentityError(IDENTITY_REPAIR)
        known = set(references.values())
        if (len(known | set(owners.values())) != len(references) + len(owners)
                or type(legacy) is not dict or any(not GAME_ID_RE.fullmatch(key)
                                                  or (alias is not None and (type(alias) is not str
                                                                             or alias not in known))
                                                  for key, alias in legacy.items())):
            raise TitleIdentityError(IDENTITY_REPAIR)
        return cls(references, owners, legacy)

    def save(self, root: Path) -> None:
        payload = json.dumps({"version": IDENTITY_VERSION, "references": self.references,
                              "owners": self.owners, "legacy_attachments": self.legacy_attachments},
                             sort_keys=True, separators=(",", ":"))
        if len(payload) + 1 > MAX_IDENTITY_BYTES:
            raise TitleIdentityError("catalog title identity registry exceeds its size limit")
        atomic_write_utf8(identity_path(root), payload + "\n")
