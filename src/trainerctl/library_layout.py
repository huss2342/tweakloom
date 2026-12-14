"""Library layout names shared by Tweakloom's readers and its Sync contract.

Constants only, and no imports: the catalog generator imports this module, so it
is part of the refresh fingerprint and should change only when the layout itself
changes. trainerctl.library_contract publishes these values to Sync in
library-contract.json; readers import them from here instead of keeping copies.
"""

# The library, relative to the checkout root; the other library names are relative to it.
LIBRARY_ROOT = 'data/library'
RAW_CATALOG_PATH = '_meta/catalog_raw.json'
# Game identity record beside each game's files; native trainer start reads it.
GAME_RECORD = 'game.json'
TRAINER_RECORD = 'trainer.json'
TRAINERLIB_RUNTIME = '_runtime/trainerlib'
DATAPACK_DIR = '_datapacks'
DATAPACK_STATE = '_datapacks/installed.json'

# Leases: an OS lock on byte 0 of a plain marker file (see library_covers).
SYNC_GUARD = '_meta/library-sync.guard'
SYNC_GUARD_MAX_BYTES = 1
COVERS_DIR = 'covers'
COVER_INDEX = 'index.json'
COVER_LEASE = '.fetch.lock'  # inside COVERS_DIR
COVER_LEASE_MAX_BYTES = 4096
# Exclusive-create marker of a running harvest writer.
HARVEST_LOCK = '_meta/master-harvest.lock'
# Names the Sync process that holds SYNC_GUARD for a child it runs inside its lease.
SYNC_LEASE_ENV = 'TWEAKLOOM_SYNC_LEASE_PID'

# Tweakloom stores, relative to the checkout root.
MOD_CONSENT_DIR = '.workbench/mod-consents'
REFRESH_RECEIPT = '.workbench/library-refresh.json'
TITLE_IDENTITY_REGISTRY = '.workbench/title-identities/registry.json'
