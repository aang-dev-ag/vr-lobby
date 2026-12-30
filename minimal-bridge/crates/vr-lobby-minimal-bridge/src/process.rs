//! Programs the bridge starts, and everything they start in turn: all of it ends with them. On
//! Unix that is a process group, on Windows a job object.

use tokio::process::{Child, Command};

/// To be applied before the program is started.
pub fn prepare(command: &mut Command) {
    command.kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
}

/// A started program with its descendants. Dropping it ends them all.
#[derive(Debug)]
pub struct Tree {
    /// The process group; 0 once it is finished with.
    #[cfg(unix)]
    group: std::sync::atomic::AtomicI32,
    #[cfg(windows)]
    job: Option<std::os::windows::io::OwnedHandle>,
}

#[cfg(unix)]
impl Tree {
    /// `child` must have been started after [`prepare`].
    pub fn of(child: &Child) -> Self {
        Self::of_group(child.id())
    }

    /// Of a process that leads a group of its own.
    pub fn of_group(leader: Option<u32>) -> Self {
        let group = leader.and_then(|id| i32::try_from(id).ok());
        Self {
            group: group.unwrap_or(0).into(),
        }
    }

    fn signal(&self, signal: i32) {
        let group = self.group.load(std::sync::atomic::Ordering::SeqCst);
        // Never 0 or 1: those would mean this program's group, or everything.
        if group > 1 {
            // SAFETY: a call without pointers. A group that is gone is not an error here.
            unsafe { libc::kill(-group, signal) };
        }
    }

    /// Asks them to end.
    pub fn terminate(&self) {
        self.signal(libc::SIGTERM);
    }

    pub fn kill(&self) {
        self.signal(libc::SIGKILL);
    }

    /// Ends what is left once the program itself has ended. The group's number may be given to
    /// another process afterwards, so it is never signalled again.
    pub fn finish(&self) {
        self.kill();
        self.group.store(0, std::sync::atomic::Ordering::SeqCst);
    }
}

#[cfg(windows)]
impl Tree {
    pub fn of(child: &Child) -> Self {
        Self::of_handle(child.raw_handle())
    }

    pub fn of_handle(process: Option<std::os::windows::io::RawHandle>) -> Self {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
            SetInformationJobObject,
        };
        let job = process.and_then(|process| {
            // SAFETY: no name and no security attributes; the handle is checked below.
            let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if raw.is_null() {
                return None;
            }
            // SAFETY: `raw` is a new handle that nothing else owns.
            let job = unsafe { OwnedHandle::from_raw_handle(raw.cast()) };
            // SAFETY: plain data, for which all zeros is a valid value.
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            // SAFETY: both handles are open and `limits` has the size that is given.
            let ok = unsafe {
                SetInformationJobObject(
                    job.as_raw_handle().cast(),
                    JobObjectExtendedLimitInformation,
                    (&raw const limits).cast(),
                    size_of_val(&limits) as u32,
                ) != 0
                    && AssignProcessToJobObject(job.as_raw_handle().cast(), process.cast()) != 0
            };
            ok.then_some(job)
        });
        if job.is_none() {
            tracing::warn!("a program's own children may outlive it: it is in no job object");
        }
        Self { job }
    }

    /// There is no asking on Windows: the program is told by its input closing.
    pub fn terminate(&self) {}

    pub fn kill(&self) {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        if let Some(job) = &self.job {
            // SAFETY: the handle is open for as long as `job` lives.
            unsafe { TerminateJobObject(job.as_raw_handle().cast(), 1) };
        }
    }

    pub fn finish(&self) {
        self.kill();
    }
}

impl Drop for Tree {
    fn drop(&mut self) {
        self.kill();
    }
}
