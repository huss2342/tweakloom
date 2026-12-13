//! Feature-only strict runtime factory. The outer integration process owns the
//! independently surviving target; this factory only connects to a fixed sibling.
#[cfg(windows)]
#[path = "recoverable-adapter.rs"]
pub mod adapter;

#[cfg(windows)]
mod fixture {
    use super::adapter::{RecoverableAdapter, wire::Endpoint};
    use std::{
        fs::{self, File, OpenOptions},
        io::{self, Read},
        mem::{size_of, zeroed},
        os::windows::{
            fs::{MetadataExt, OpenOptionsExt},
            io::{AsHandle, AsRawHandle},
        },
        path::Path,
    };
    use tweakloom_trainer_host::{
        broker::{DurableTarget, SessionContext, TargetError, TargetIdentity},
        durable_model::ProcessIdentity,
        model::Program,
        runtime_owner::serve_runtime_with_recovery,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_INFO, FILE_SHARE_READ,
        FileIdInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
    };

    fn invalid() -> io::Error {
        io::ErrorKind::InvalidData.into()
    }
    #[derive(Eq, PartialEq)]
    struct EndpointSnapshot {
        volume: u64,
        id: [u8; 16],
        size: u64,
        links: u32,
        attributes: u32,
        modified: u64,
        created: u64,
    }
    fn endpoint(directory: &Path) -> io::Result<Endpoint> {
        let path = directory.join("recoverable-target.endpoint.json");
        for ancestor in path.ancestors() {
            let metadata = fs::symlink_metadata(ancestor)?;
            if metadata.file_attributes() & 0x400 != 0
                || metadata.is_symlink()
                || (ancestor != path && !metadata.is_dir())
            {
                return Err(invalid());
            }
        }
        let canonical = fs::canonicalize(directory)?.join("recoverable-target.endpoint.json");
        if fs::canonicalize(&path)? != canonical {
            return Err(invalid());
        }
        // Read-only sharing pins the opened name against concurrent replacement,
        // writes and deletion until all bounded bytes/metadata are validated.
        let file = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&path)?;
        let snapshot = || -> io::Result<EndpointSnapshot> {
            let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
            let mut id: FILE_ID_INFO = unsafe { zeroed() };
            if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
                || unsafe {
                    GetFileInformationByHandleEx(
                        file.as_raw_handle(),
                        FileIdInfo,
                        (&mut id as *mut FILE_ID_INFO).cast(),
                        size_of::<FILE_ID_INFO>() as u32,
                    )
                } == 0
            {
                return Err(io::Error::last_os_error());
            }
            let size = (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow);
            let write = (u64::from(info.ftLastWriteTime.dwHighDateTime) << 32)
                | u64::from(info.ftLastWriteTime.dwLowDateTime);
            let created = (u64::from(info.ftCreationTime.dwHighDateTime) << 32)
                | u64::from(info.ftCreationTime.dwLowDateTime);
            Ok(EndpointSnapshot {
                volume: id.VolumeSerialNumber,
                id: id.FileId.Identifier,
                size,
                links: info.nNumberOfLinks,
                attributes: info.dwFileAttributes,
                modified: write,
                created,
            })
        };
        let before = snapshot()?;
        if before.size == 0
            || before.size > 4096
            || before.links != 1
            || before.attributes & (0x10 | 0x400) != 0
            || !file.metadata()?.is_file()
        {
            return Err(invalid());
        }
        let mut bytes = Vec::with_capacity(before.size as usize);
        (&file).take(4097).read_to_end(&mut bytes)?;
        if bytes.len() as u64 != before.size
            || snapshot()? != before
            || fs::canonicalize(path)? != canonical
        {
            return Err(invalid());
        }
        let endpoint: Endpoint = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
        if !endpoint.validate() {
            return Err(invalid());
        }
        Ok(endpoint)
    }
    pub fn run() -> io::Result<i32> {
        if std::env::args_os().len() != 1 {
            return Err(invalid());
        }
        let executable = std::env::current_exe()?;
        let directory = executable.parent().ok_or_else(invalid)?.to_owned();
        let recovery_directory = directory.clone();
        let input: File = io::stdin().as_handle().try_clone_to_owned()?.into();
        let output: File = io::stdout().as_handle().try_clone_to_owned()?.into();
        let receipt: File = io::stderr().as_handle().try_clone_to_owned()?.into();
        Ok(serve_runtime_with_recovery(
            input,
            output,
            receipt,
            move |program: &Program, context: &SessionContext| {
                let endpoint = endpoint(&directory).map_err(|_| TargetError::Unavailable)?;
                if context.game_id != endpoint.identity.game_id
                    || context.game_build != endpoint.identity.game_build
                    || !context.permitted_modes.contains(&endpoint.identity.mode)
                    || program.document.bindings.is_empty()
                {
                    return Err(TargetError::Unavailable);
                }
                let identity = endpoint.identity.public();
                let mut target =
                    RecoverableAdapter::connect(&endpoint).map_err(|_| TargetError::Unavailable)?;
                // Actual retained HANDLE birth; the descriptor's integers alone never suffice.
                target.birth(&identity)?;
                Ok((target, identity))
            },
            move |program: &Program,
                  context: &SessionContext,
                  sealed_identity: &TargetIdentity,
                  sealed_birth: &ProcessIdentity| {
                let endpoint =
                    endpoint(&recovery_directory).map_err(|_| TargetError::Unavailable)?;
                if endpoint.identity.public() != *sealed_identity
                    || context.game_id != sealed_identity.game_id
                    || context.game_build != sealed_identity.game_build
                    || !context.permitted_modes.contains(&sealed_identity.mode)
                    || program.document.bindings.is_empty()
                {
                    return Err(TargetError::Unavailable);
                }
                // The endpoint is fixed fixture configuration, not a caller
                // target selector. Reconnection still requires the complete
                // authenticated old identity and actual held OS process birth.
                let mut target =
                    RecoverableAdapter::connect(&endpoint).map_err(|_| TargetError::Unavailable)?;
                if target.birth(sealed_identity)? != *sealed_birth {
                    return Err(TargetError::Unavailable);
                }
                Ok(target)
            },
        ))
    }
}
fn main() {
    std::panic::set_hook(Box::new(|_| {}));
    #[cfg(windows)]
    let code = match std::panic::catch_unwind(fixture::run) {
        Ok(Ok(code)) => code,
        _ => 2,
    };
    #[cfg(not(windows))]
    let code = 2;
    std::process::exit(code);
}
