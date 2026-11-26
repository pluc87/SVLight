use std::io;
#[cfg(windows)]
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::process::{Child, Command, Output, Stdio};
#[cfg(windows)]
use std::ptr::null;
use std::sync::{Arc, Mutex, Weak};
#[cfg(windows)]
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject,
};

#[cfg(windows)]
pub struct ProcessJob(OwnedHandle);

#[cfg(windows)]
impl ProcessJob {
    pub fn for_child(child: &mut Child) -> io::Result<Self> {
        Self::attach(child.as_raw_handle()).inspect_err(|_| {
            let _ = child.kill();
            let _ = child.wait();
        })
    }

    pub fn for_pty(child: &mut dyn portable_pty::Child) -> io::Result<Self> {
        let result = child
            .as_raw_handle()
            .ok_or(io::Error::other("Processus du terminal indisponible."))
            .and_then(Self::attach);
        result.inspect_err(|_| {
            let _ = child.kill();
            let _ = child.wait();
        })
    }

    fn attach(process: RawHandle) -> io::Result<Self> {
        unsafe {
            let raw = CreateJobObjectW(null(), null());
            if raw.is_null() {
                return Err(io::Error::last_os_error());
            }
            let handle = OwnedHandle::from_raw_handle(raw);
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                raw,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of_val(&limits) as u32,
            ) == 0
                || AssignProcessToJobObject(raw, process) == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(Self(handle))
        }
    }

    pub fn stop(&self) {
        unsafe {
            TerminateJobObject(self.0.as_raw_handle(), 1);
        }
    }
}

#[cfg(unix)]
pub struct ProcessJob {
    group: libc::pid_t,
    active: std::sync::atomic::AtomicBool,
}

#[cfg(unix)]
impl ProcessJob {
    fn new(process_id: u32) -> io::Result<Self> {
        let group = libc::pid_t::try_from(process_id).map_err(io::Error::other)?;
        if group <= 1 || unsafe { libc::getpgid(group) } != group {
            return Err(io::Error::other(
                "Le processus ne possède pas son propre groupe.",
            ));
        }
        Ok(Self {
            group,
            active: std::sync::atomic::AtomicBool::new(true),
        })
    }

    pub fn for_child(child: &mut Child) -> io::Result<Self> {
        Self::new(child.id()).inspect_err(|_| {
            let _ = child.kill();
            let _ = child.wait();
        })
    }

    pub fn for_pty(child: &mut dyn portable_pty::Child) -> io::Result<Self> {
        child
            .process_id()
            .ok_or(io::Error::other("Processus du terminal indisponible."))
            .and_then(Self::new)
            .inspect_err(|_| {
                let _ = child.kill();
                let _ = child.wait();
            })
    }

    pub fn stop(&self) {
        if self.active.swap(false, std::sync::atomic::Ordering::AcqRel) {
            // The group is owned by this child, separate from the editor process.
            unsafe { libc::killpg(self.group, libc::SIGKILL) };
        }
    }
}

#[cfg(unix)]
impl Drop for ProcessJob {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(all(test, unix))]
mod unix_tests {
    use super::*;

    #[test]
    fn stops_an_isolated_child() {
        let mut child = crate::platform::background("/bin/sh")
            .args(["-c", "exec sleep 10"])
            .spawn()
            .unwrap();
        let job = ProcessJob::for_child(&mut child).unwrap();
        job.stop();
        assert!(!child.wait().unwrap().success());
    }
}

pub struct CommandJobs(Mutex<Option<Vec<Weak<ProcessJob>>>>);

impl Default for CommandJobs {
    fn default() -> Self {
        Self(Mutex::new(Some(Vec::new())))
    }
}

impl CommandJobs {
    pub fn stop(&self) {
        if let Some(jobs) = self.0.lock().unwrap().take() {
            for job in jobs.into_iter().filter_map(|job| job.upgrade()) {
                job.stop();
            }
        }
    }

    pub fn output(&self, command: &mut Command) -> io::Result<Output> {
        let mut process = command
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let job = Arc::new(ProcessJob::for_child(&mut process)?);
        {
            let mut slots = self.0.lock().unwrap();
            let Some(jobs) = slots.as_mut() else {
                job.stop();
                let _ = process.wait();
                return Err(io::Error::other(
                    "Cette fenêtre n’exécute plus de commandes.",
                ));
            };
            jobs.retain(|job| job.strong_count() > 0);
            jobs.push(Arc::downgrade(&job));
        }
        process.wait_with_output()
    }
}
