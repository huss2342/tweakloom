//! Read-only owned-fixture mapping that makes Windows defer file deletion.
//! This supplies a physical failure condition, never a cleanup proof or hook.
use std::{
    fs::{File, OpenOptions},
    io,
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
};
use windows_sys::Win32::{
    Storage::FileSystem::{
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    },
    System::Memory::{
        CreateFileMappingW, FILE_MAP_READ, MEMORY_MAPPED_VIEW_ADDRESS, MapViewOfFile,
        PAGE_READONLY, UnmapViewOfFile,
    },
};

pub struct MappedJournal {
    view: Option<MEMORY_MAPPED_VIEW_ADDRESS>,
    _mapping: OwnedHandle,
    _file: File,
}
impl MappedJournal {
    pub fn hold(path: &Path) -> io::Result<Self> {
        if path.file_name().and_then(|v| v.to_str()) != Some("runtime-custody.journal-header") {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let file = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let metadata = file.metadata()?;
        if !metadata.is_file() || metadata.len() == 0 || metadata.len() > 1024 * 1024 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mapping = unsafe {
            CreateFileMappingW(
                file.as_raw_handle(),
                std::ptr::null(),
                PAGE_READONLY,
                0,
                0,
                std::ptr::null(),
            )
        };
        if mapping.is_null() {
            return Err(io::Error::last_os_error());
        }
        let mapping = unsafe { OwnedHandle::from_raw_handle(mapping) };
        let view = unsafe { MapViewOfFile(mapping.as_raw_handle(), FILE_MAP_READ, 0, 0, 0) };
        if view.Value.is_null() {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            view: Some(view),
            _mapping: mapping,
            _file: file,
        })
    }
    pub fn release(mut self) -> io::Result<()> {
        self.unmap()
    }
    fn unmap(&mut self) -> io::Result<()> {
        if let Some(view) = self.view {
            if unsafe { UnmapViewOfFile(view) } == 0 {
                return Err(io::Error::last_os_error());
            }
            self.view.take();
        }
        Ok(())
    }
}
impl Drop for MappedJournal {
    fn drop(&mut self) {
        let _ = self.unmap();
    }
}
