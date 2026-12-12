use crate::error::AppError;

/// Windows launchers and their descendants must end with their harness session,
/// including when the Desktop process exits before async cleanup can run.
pub struct ChildJob {
    #[cfg(windows)]
    _handle: Option<std::os::windows::io::OwnedHandle>,
    /// A bot's process: when this ends, its tree ends too, except the virtual
    /// machines under it (`keep_vms`).
    #[cfg(windows)]
    vm_owner: Option<u32>,
}

/// Image names that outlive the process that started them: a bot's computer.
fn is_vm(image: &str) -> bool {
    image.to_ascii_lowercase().starts_with("qemu-system")
}

/// Everyone under `root` (not `root` itself) in a `(pid, parent, image)` table.
fn below(table: &[(u32, u32, String)], root: u32) -> Vec<(u32, String)> {
    let mut seen = vec![root];
    loop {
        let more: Vec<u32> = table
            .iter()
            .filter(|(pid, parent, _)| seen.contains(parent) && !seen.contains(pid))
            .map(|(pid, ..)| *pid)
            .collect();
        if more.is_empty() {
            break;
        }
        seen.extend(more);
    }
    table
        .iter()
        .filter(|(pid, _, _)| *pid != root && seen.contains(pid))
        .map(|(pid, _, image)| (*pid, image.clone()))
        .collect()
}

#[cfg(windows)]
fn processes() -> Vec<(u32, u32, String)> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    let mut table = Vec::new();
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return table;
    }
    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    let mut more = unsafe { Process32FirstW(snapshot, &mut entry) } != 0;
    while more {
        let length = entry.szExeFile.iter().position(|c| *c == 0).unwrap_or(0);
        table.push((
            entry.th32ProcessID,
            entry.th32ParentProcessID,
            String::from_utf16_lossy(&entry.szExeFile[..length]),
        ));
        more = unsafe { Process32NextW(snapshot, &mut entry) } != 0;
    }
    unsafe { CloseHandle(snapshot) };
    table
}

/// Ends everything under `root` except virtual machines.
#[cfg(windows)]
fn end_tree_keeping_vms(root: u32) {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
    for (pid, image) in below(&processes(), root) {
        if is_vm(&image) {
            continue;
        }
        let handle = unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) };
        if !handle.is_null() {
            unsafe {
                TerminateProcess(handle, 1);
                CloseHandle(handle);
            }
        }
    }
}

impl Drop for ChildJob {
    fn drop(&mut self) {
        #[cfg(windows)]
        if let Some(root) = self.vm_owner {
            end_tree_keeping_vms(root);
        }
    }
}

impl ChildJob {
    /// For a bot's process: no kill-on-close job, because that would also end
    /// the bot's computer. Its tree ends when this is dropped, QEMU excepted, so
    /// the next process reconnects to the same machine with its files.
    ///
    /// ponytail: if NovaDesk itself is killed, the tree is not ended here; Nova
    /// leaves when its stdin closes. A kill-on-close job cannot exempt QEMU.
    pub fn attach_keeping_vms(child: &tokio::process::Child) -> Result<Self, AppError> {
        #[cfg(windows)]
        {
            let root = child
                .id()
                .ok_or_else(|| AppError::Agent("Harness process has already exited".into()))?;
            Ok(Self {
                _handle: None,
                vm_owner: Some(root),
            })
        }
        #[cfg(not(windows))]
        {
            Self::attach(child)
        }
    }

    pub fn attach(child: &tokio::process::Child) -> Result<Self, AppError> {
        #[cfg(windows)]
        {
            use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
            use windows_sys::Win32::System::JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
                SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            };
            let process = child
                .raw_handle()
                .ok_or_else(|| AppError::Agent("Harness process has already exited".into()))?;
            // The returned handle is owned here; closing it is the kernel's kill signal.
            let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if handle.is_null() {
                return Err(AppError::Agent(std::io::Error::last_os_error().to_string()));
            }
            let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let configured = unsafe {
                SetInformationJobObject(
                    handle.as_raw_handle(),
                    JobObjectExtendedLimitInformation,
                    std::ptr::from_ref(&limits).cast(),
                    std::mem::size_of_val(&limits) as u32,
                )
            };
            if configured == 0
                || unsafe { AssignProcessToJobObject(handle.as_raw_handle(), process) } == 0
            {
                return Err(AppError::Agent(format!(
                    "Could not contain the harness process tree: {}",
                    std::io::Error::last_os_error()
                )));
            }
            Ok(Self {
                _handle: Some(handle),
                vm_owner: None,
            })
        }
        #[cfg(not(windows))]
        {
            let _ = child;
            Ok(Self {})
        }
    }
}

#[cfg(test)]
mod tree_tests {
    use super::*;

    #[test]
    fn a_process_tree_ends_except_the_machine() {
        let table = vec![
            (1, 0, "explorer.exe".into()),
            (10, 1, "nova.exe".into()),
            (11, 10, "python.exe".into()),
            (12, 11, "qemu-system-x86_64.exe".into()),
            (13, 11, "cmd.exe".into()),
            (14, 13, "node.exe".into()),
            (99, 1, "unrelated.exe".into()),
        ];
        let doomed: Vec<u32> = below(&table, 10)
            .into_iter()
            .filter(|(_, image)| !is_vm(image))
            .map(|(pid, _)| pid)
            .collect();
        assert_eq!(doomed, vec![11, 13, 14]);
        assert!(is_vm("QEMU-SYSTEM-x86_64.exe") && !is_vm("python.exe"));
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn closing_the_job_stops_a_live_child() {
        let mut command = tokio::process::Command::new("cmd.exe");
        command
            .args(["/d", "/c", "ping -n 30 127.0.0.1 >nul"])
            .creation_flags(0x08000000)
            .kill_on_drop(true);
        let mut child = command.spawn().unwrap();
        let job = ChildJob::attach(&child).unwrap();
        assert!(child.try_wait().unwrap().is_none());
        drop(job);
        tokio::time::timeout(std::time::Duration::from_secs(3), child.wait())
            .await
            .unwrap()
            .unwrap();
        // Closing a Windows job may terminate members with exit code zero.
    }
}
