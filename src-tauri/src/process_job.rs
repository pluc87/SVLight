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

#[cfg(test)]
mod command_tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn captures_stderr_while_stdout_is_open() {
        #[cfg(windows)]
        let mut command = {
            let mut command = crate::platform::background("powershell.exe");
            command.args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "[Console]::Error.Write('x' * 262144); [Console]::Write('ok')",
            ]);
            command
        };
        #[cfg(unix)]
        let mut command = {
            let mut command = crate::platform::background("/bin/sh");
            command.args(["-c", "head -c 262144 /dev/zero >&2; printf ok"]);
            command
        };
        let output = CommandJobs::default()
            .output_with_timeout(&mut command, 64, Duration::from_secs(10))
            .unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout, b"ok");
        assert_eq!(output.stderr.len(), 16_384);
    }

    #[test]
    fn stopping_registered_commands_ends_a_running_process() {
        let jobs = Arc::new(CommandJobs::default());
        let background = jobs.clone();
        let worker = std::thread::spawn(move || {
            #[cfg(windows)]
            let mut command = {
                let mut command = crate::platform::background("powershell.exe");
                command.args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "Start-Sleep -Seconds 20",
                ]);
                command
            };
            #[cfg(unix)]
            let mut command = {
                let mut command = crate::platform::background("/bin/sleep");
                command.arg("20");
                command
            };
            background.output_with_timeout(&mut command, 4096, Duration::from_secs(15))
        });
        let until = std::time::Instant::now() + Duration::from_secs(5);
        while jobs.0.lock().unwrap().as_ref().is_some_and(Vec::is_empty) {
            assert!(
                std::time::Instant::now() < until,
                "Le processus n’a pas démarré."
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        jobs.stop();
        assert!(!worker.join().unwrap().unwrap().status.success());
    }

    #[test]
    fn timed_command_returns_when_the_process_stalls() {
        #[cfg(windows)]
        let mut command = {
            let mut command = crate::platform::background("powershell.exe");
            command.args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Start-Sleep -Seconds 20",
            ]);
            command
        };
        #[cfg(unix)]
        let mut command = {
            let mut command = crate::platform::background("/bin/sleep");
            command.arg("20");
            command
        };
        let error = CommandJobs::default()
            .output_with_timeout(&mut command, 4096, Duration::from_millis(150))
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
    }
}

pub fn write_agent_line(
    job: &Arc<ProcessJob>,
    input: &Mutex<std::process::ChildStdin>,
    message: &serde_json::Value,
) -> io::Result<()> {
    use std::io::Write;

    let mut packet = serde_json::to_vec(message)?;
    packet.push(b'\n');
    let mut input = input
        .lock()
        .map_err(|_| io::Error::other("Entrée de l’agent indisponible."))?;
    with_deadline(job, std::time::Duration::from_secs(10), || {
        input.write_all(&packet).and_then(|_| input.flush())
    })
}

pub fn read_agent_line(reader: &mut impl io::BufRead, buffer: &mut Vec<u8>) -> io::Result<bool> {
    use std::io::{BufRead, Read};
    const LIMIT: u64 = 16 * 1024 * 1024;
    buffer.clear();
    let count = reader.take(LIMIT + 1).read_until(b'\n', buffer)?;
    if count as u64 > LIMIT {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Message de l’agent trop volumineux.",
        ));
    }
    Ok(count > 0)
}

pub fn with_deadline<T>(
    job: &Arc<ProcessJob>,
    timeout: std::time::Duration,
    operation: impl FnOnce() -> io::Result<T>,
) -> io::Result<T> {
    let job = job.clone();
    let (done, wait) = std::sync::mpsc::channel::<()>();
    let timer = std::thread::spawn(move || {
        let timed_out =
            wait.recv_timeout(timeout) == Err(std::sync::mpsc::RecvTimeoutError::Timeout);
        if timed_out {
            job.stop();
        }
        timed_out
    });
    let result = operation();
    drop(done);
    if timer
        .join()
        .map_err(|_| io::Error::other("Minuterie interrompue."))?
    {
        return Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "Délai de commande dépassé.",
        ));
    }
    result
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
        self.output_with_timeout(
            command,
            8 * 1024 * 1024,
            std::time::Duration::from_secs(120),
        )
    }

    pub fn output_limited(&self, command: &mut Command, limit: usize) -> io::Result<Output> {
        self.output_with_timeout(command, limit, std::time::Duration::from_secs(45))
    }

    pub fn output_with_timeout(
        &self,
        command: &mut Command,
        limit: usize,
        timeout: std::time::Duration,
    ) -> io::Result<Output> {
        use std::io::Read;

        fn capture(mut input: impl Read, limit: usize) -> io::Result<Vec<u8>> {
            let mut bytes = Vec::new();
            (&mut input).take(limit as u64).read_to_end(&mut bytes)?;
            io::copy(&mut input, &mut io::sink())?;
            Ok(bytes)
        }

        let (mut process, job) = self.spawn(command)?;
        drop(process.stdin.take());
        let stdout = process
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("Sortie indisponible."))?;
        let stderr = process
            .stderr
            .take()
            .ok_or_else(|| io::Error::other("Sortie d’erreur indisponible."))?;
        with_deadline(&job, timeout, || {
            let errors = std::thread::spawn(move || capture(stderr, 16_384));
            let stdout = capture(stdout, limit);
            let status = process.wait()?;
            let stderr = errors
                .join()
                .map_err(|_| io::Error::other("Lecture d’erreur interrompue."))??;
            Ok(Output {
                status,
                stdout: stdout?,
                stderr,
            })
        })
    }

    fn spawn(&self, command: &mut Command) -> io::Result<(std::process::Child, Arc<ProcessJob>)> {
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
        Ok((process, job))
    }
}
