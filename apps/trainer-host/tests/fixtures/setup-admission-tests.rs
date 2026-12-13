// Staged tests, authored before the candidate production change. ALL UNRUN.
// Intended include: storage_custody.rs windows::tests, after existing helpers.
mod setup_admission {
    use super::*;
    use std::{
        fs::{self, File, OpenOptions},
        io::{Read, Seek, SeekFrom, Write},
        os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle},
        path::{Path, PathBuf},
    };
    use windows_sys::Win32::{
        Storage::FileSystem::{
            DELETE, FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_ID_INFO,
            FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FileDispositionInfo, FileIdInfo,
            GetFileInformationByHandleEx, SetFileInformationByHandle,
        },
        System::IO::DeviceIoControl,
    };

    // Independent expected contract strings, not copied from SetupSlot::ALL.
    const SETUP_NAMES: [&str; 4] = [
        "adapter-setup.intent",
        "adapter-setup.intent-pending",
        "adapter-setup.receipt",
        "adapter-setup.receipt-pending",
    ];

    #[derive(Debug, PartialEq, Eq)]
    struct Snapshot {
        volume: u64,
        file: [u8; 16],
        bytes: Vec<u8>,
    }

    fn full_identity(file: &File) -> (u64, [u8; 16]) {
        let mut value: FILE_ID_INFO = unsafe { std::mem::zeroed() };
        assert_ne!(
            unsafe {
                GetFileInformationByHandleEx(
                    file.as_raw_handle(),
                    FileIdInfo,
                    (&mut value as *mut FILE_ID_INFO).cast(),
                    std::mem::size_of::<FILE_ID_INFO>() as u32,
                )
            },
            0
        );
        (value.VolumeSerialNumber, value.FileId.Identifier)
    }

    fn snapshot(path: &Path) -> Snapshot {
        let file = File::open(path).unwrap();
        let (volume, id) = full_identity(&file);
        Snapshot {
            volume,
            file: id,
            bytes: fs::read(path).unwrap(),
        }
    }

    fn assert_unresolved(result: Result<Gate, CustodyError>) {
        assert!(matches!(result, Err(CustodyError::Unresolved)));
    }

    #[test]
    fn setup_admission_each_fixed_slot_blocks_before_stale_storage_cleanup() {
        for name in SETUP_NAMES {
            let profile = RuntimeProfile::new();
            let selected = profile.0.join(name);
            let pending = profile.0.join(PENDING);
            fs::write(&selected, b"unresolved setup sentinel").unwrap();
            fs::write(&pending, b"stale storage pending sentinel").unwrap();
            let selected_before = snapshot(&selected);
            let pending_before = snapshot(&pending);

            assert_unresolved(reserve_gate(&profile.0, &current_owner()));

            assert_eq!(snapshot(&selected), selected_before);
            assert_eq!(snapshot(&pending), pending_before);
            assert!(!profile.0.join(ACTIVE).exists());
            // Failed admission must release its temporary Gate.
            let recovery = Gate::acquire_journal(&profile.0).unwrap();
            recovery.verify().unwrap();
        }
    }

    #[test]
    fn setup_admission_empty_and_committed_looking_receipts_do_not_gain_exception() {
        for bytes in [
            b"".as_slice(),
            br#"{"status":"committed","ready":true}"#.as_slice(),
        ] {
            let profile = RuntimeProfile::new();
            let selected = profile.0.join("adapter-setup.receipt");
            let pending = profile.0.join(PENDING);
            fs::write(&selected, bytes).unwrap();
            fs::write(&pending, b"do not reclaim").unwrap();
            let selected_before = snapshot(&selected);
            let pending_before = snapshot(&pending);

            assert_unresolved(reserve_gate(&profile.0, &current_owner()));

            assert_eq!(snapshot(&selected), selected_before);
            assert_eq!(snapshot(&pending), pending_before);
        }
    }

    #[test]
    fn setup_admission_blocks_storage_lease_and_both_runtime_gate_paths() {
        for name in SETUP_NAMES {
            let profile = RuntimeProfile::new();
            let selected = profile.0.join(name);
            fs::write(&selected, b"pending setup").unwrap();
            let before = snapshot(&selected);
            let owner = current_owner();
            for purpose in [Purpose::Read, Purpose::Mutation, Purpose::Runtime] {
                assert!(matches!(
                    Lease::acquire(&profile.0, purpose, &"a".repeat(32), &owner),
                    Err(CustodyError::Unresolved)
                ));
                assert_eq!(snapshot(&selected), before);
            }
            assert!(matches!(
                RuntimeLease::reserve(&profile.0, &"a".repeat(32), &"b".repeat(32), &owner),
                Err(CustodyError::Unresolved)
            ));
            assert!(matches!(
                reserve_runtime_gate(&profile.0, &owner),
                Err(CustodyError::Unresolved)
            ));
            assert_eq!(snapshot(&selected), before);
            assert!(!profile.0.join(ACTIVE).exists());
        }
    }

    #[test]
    fn setup_admission_keeps_lock_only_recovery_and_runtime_slots_separate() {
        for name in SETUP_NAMES {
            let profile = RuntimeProfile::new();
            let selected = profile.0.join(name);
            fs::write(&selected, b"not a runtime journal").unwrap();
            let before = snapshot(&selected);
            {
                let gate = Gate::acquire_journal(&profile.0).unwrap();
                gate.verify().unwrap();
                for slot in crate::profile_custody::windows::JournalSlot::ALL {
                    assert!(gate.load_journal(slot).unwrap().is_none());
                }
                assert!(matches!(
                    Gate::acquire_journal(&profile.0),
                    Err(CustodyError::Busy)
                ));
            }
            assert_eq!(snapshot(&selected), before);
            let second_recovery = Gate::acquire_journal(&profile.0).unwrap();
            second_recovery.verify().unwrap();
        }
    }

    #[test]
    fn setup_admission_absence_keeps_existing_stale_pending_cleanup() {
        let profile = RuntimeProfile::new();
        let pending = profile.0.join(PENDING);
        fs::write(&pending, b"legacy unpublished storage record").unwrap();
        let gate = reserve_gate(&profile.0, &current_owner()).unwrap();
        assert!(!pending.exists());
        for name in SETUP_NAMES {
            assert!(!profile.0.join(name).exists());
        }
        drop(gate);
        let reacquired = Gate::acquire_storage(&profile.0).unwrap();
        reacquired.verify().unwrap();
    }

    #[test]
    fn setup_admission_does_not_glob_unrelated_names() {
        let profile = RuntimeProfile::new();
        let unrelated = profile.0.join("adapter-setup.intent.backup");
        fs::write(&unrelated, b"unrelated exact-name control").unwrap();
        let before = snapshot(&unrelated);
        let gate = reserve_gate(&profile.0, &current_owner()).unwrap();
        gate.verify().unwrap();
        drop(gate);
        assert_eq!(snapshot(&unrelated), before);
    }

    #[test]
    fn setup_admission_case_alias_is_still_present() {
        let profile = RuntimeProfile::new();
        let selected = profile.0.join("ADAPTER-SETUP.INTENT");
        fs::write(&selected, b"same Windows fixed entry").unwrap();
        let before = snapshot(&selected);
        assert_unresolved(Gate::acquire_storage(&profile.0));
        assert_eq!(snapshot(&selected), before);
    }

    #[test]
    fn setup_admission_selected_directories_are_preserved_conflicts() {
        for name in SETUP_NAMES {
            let profile = RuntimeProfile::new();
            let selected = profile.0.join(name);
            fs::create_dir(&selected).unwrap();
            let sentinel = selected.join("owned-unknown-marker");
            fs::write(&sentinel, b"preserve directory contents").unwrap();
            let before = snapshot(&sentinel);
            let directory = OpenOptions::new()
                .read(true)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                .open(&selected)
                .unwrap();
            let directory_before = full_identity(&directory);
            assert_unresolved(Gate::acquire_storage(&profile.0));
            assert_eq!(snapshot(&sentinel), before);
            assert_eq!(full_identity(&directory), directory_before);
        }
    }

    #[test]
    fn setup_admission_hardlinked_selected_entries_are_not_deleted() {
        for name in SETUP_NAMES {
            let profile = RuntimeProfile::new();
            let outside_name = profile.0.join("owned-public-alias");
            let selected = profile.0.join(name);
            fs::write(&outside_name, b"public owned alias bytes").unwrap();
            fs::hard_link(&outside_name, &selected).unwrap();
            let before = snapshot(&outside_name);
            assert_eq!(snapshot(&selected), before);
            assert_unresolved(Gate::acquire_storage(&profile.0));
            assert_eq!(snapshot(&selected), before);
            assert_eq!(snapshot(&outside_name), before);
        }
    }

    #[test]
    fn setup_admission_delete_pending_status_is_not_absence() {
        let profile = RuntimeProfile::new();
        let selected = profile.0.join("adapter-setup.intent-pending");
        let pending = profile.0.join(PENDING);
        fs::write(&pending, b"stale pending must survive probe error").unwrap();
        let pending_before = snapshot(&pending);
        let mut held = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .access_mode(FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .open(&selected)
            .unwrap();
        held.write_all(b"owned deletion-pending fixture").unwrap();
        held.sync_all().unwrap();
        let before = full_identity(&held);
        let delete = FILE_DISPOSITION_INFO { DeleteFile: true };
        assert_ne!(
            unsafe {
                SetFileInformationByHandle(
                    held.as_raw_handle(),
                    FileDispositionInfo,
                    (&delete as *const FILE_DISPOSITION_INFO).cast(),
                    std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
                )
            },
            0
        );
        // This is an actual non-not-found open failure, not an injected bool.
        let error = File::open(&selected).unwrap_err();
        assert_ne!(error.raw_os_error(), Some(2));

        assert_unresolved(reserve_gate(&profile.0, &current_owner()));

        assert_eq!(full_identity(&held), before);
        held.seek(SeekFrom::Start(0)).unwrap();
        let mut bytes = Vec::new();
        held.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"owned deletion-pending fixture");
        assert_eq!(snapshot(&pending), pending_before);
        drop(held); // Only the test's prior disposition deletes its own entry.
        assert!(!selected.exists());
    }

    // Same private fixture ABI as the accepted staged namespace reparse tests.
    fn set_junction(file: &File, target: &Path) -> std::io::Result<()> {
        let target: Vec<u16> = std::ffi::OsStr::new(&format!(r"\??\{}", target.display()))
            .encode_wide()
            .collect();
        let mut buf = Vec::new();
        buf.extend_from_slice(&0xa0000003_u32.to_le_bytes());
        let data_len = 8 + (target.len() + 2) * 2;
        buf.extend_from_slice(&(data_len as u16).to_le_bytes());
        buf.extend_from_slice(&0_u16.to_le_bytes());
        buf.extend_from_slice(&0_u16.to_le_bytes());
        buf.extend_from_slice(&((target.len() * 2) as u16).to_le_bytes());
        buf.extend_from_slice(&(((target.len() + 1) * 2) as u16).to_le_bytes());
        buf.extend_from_slice(&0_u16.to_le_bytes());
        for unit in target {
            buf.extend_from_slice(&unit.to_le_bytes());
        }
        buf.extend_from_slice(&[0; 4]);
        let mut returned = 0;
        let ok = unsafe {
            DeviceIoControl(
                file.as_raw_handle(),
                0x000900a4,
                buf.as_ptr().cast(),
                buf.len() as u32,
                std::ptr::null_mut(),
                0,
                &mut returned,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    struct Junction(PathBuf);
    impl Drop for Junction {
        fn drop(&mut self) {
            let _ = fs::remove_dir(&self.0);
        }
    }

    #[test]
    fn setup_admission_dangling_reparse_is_not_followed_or_treated_absent() {
        let profile = RuntimeProfile::new();
        let selected = profile.0.join("adapter-setup.receipt-pending");
        fs::create_dir(&selected).unwrap();
        let junction = Junction(selected.clone());
        let handle = OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&selected)
            .unwrap();
        let before = full_identity(&handle);
        let missing_target = profile.0.join("missing-owned-target");
        assert!(!missing_target.exists());
        set_junction(&handle, &missing_target).unwrap();
        assert_unresolved(Gate::acquire_storage(&profile.0));
        assert_eq!(full_identity(&handle), before);
        assert!(!missing_target.exists());
        drop(handle);
        drop(junction);
    }
}
