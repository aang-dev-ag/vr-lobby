//! What the sidecar connects back to, which only this user can open: a Unix socket in a folder of
//! its own, or a named pipe on Windows.

#[cfg(unix)]
pub use unix::Listener;
#[cfg(windows)]
pub use windows::Listener;

#[cfg(unix)]
mod unix {
    use std::path::{Path, PathBuf};

    use anyhow::{Context, Result};
    use tokio::net::{UnixListener, UnixStream};

    use crate::paths::private_temp;

    /// A socket's path may be about this long.
    const MAX_PATH: usize = 100;
    const NAME: &str = "video.sock";

    /// A socket in a folder of its own, mode 0700.
    pub struct Listener {
        _dir: tempfile::TempDir,
        pub path: PathBuf,
        socket: UnixListener,
    }

    impl Listener {
        pub fn bind() -> Result<Self> {
            let mut dir = private_temp("vrlmb", None)?;
            // A long TMPDIR would not fit into a socket's address.
            if dir.path().join(NAME).as_os_str().len() >= MAX_PATH {
                dir = private_temp("vrlmb", Some(Path::new("/tmp")))?;
            }
            let path = dir.path().join(NAME);
            let socket = UnixListener::bind(&path)
                .with_context(|| format!("cannot listen on {}", path.display()))?;
            Ok(Self {
                _dir: dir,
                path,
                socket,
            })
        }

        pub async fn accept(self) -> Result<UnixStream> {
            Ok(self.socket.accept().await?.0)
        }
    }
}

#[cfg(windows)]
mod windows {
    use std::path::PathBuf;

    use anyhow::{Context, Result, anyhow};
    use tokio::net::windows::named_pipe::{NamedPipeServer, PipeMode, ServerOptions};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;

    /// A pipe that only its owner may open.
    pub struct Listener {
        pub path: PathBuf,
        pipe: NamedPipeServer,
    }

    impl Listener {
        pub fn bind() -> Result<Self> {
            let name = crate::contracts::random_id().map_err(|e| anyhow!("{e}"))?;
            let path = format!(r"\\.\pipe\vr-lobby-moonlight-{name}");

            // Everything for the owner, nothing inherited, nobody else.
            let sddl: Vec<u16> = "D:P(A;;GA;;;OW)\0".encode_utf16().collect();
            let mut descriptor = std::ptr::null_mut();
            // SAFETY: the string is NUL-terminated; the descriptor is freed below.
            let made = unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl.as_ptr(),
                    SDDL_REVISION_1,
                    &mut descriptor,
                    std::ptr::null_mut(),
                )
            };
            anyhow::ensure!(made != 0, std::io::Error::last_os_error());
            let mut attributes = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: descriptor,
                bInheritHandle: 0,
            };
            let mut options = ServerOptions::new();
            options
                .pipe_mode(PipeMode::Byte)
                .first_pipe_instance(true)
                .reject_remote_clients(true)
                .max_instances(1);
            // SAFETY: `attributes` and the descriptor it names are valid for the call.
            let pipe = unsafe {
                options.create_with_security_attributes_raw(&path, (&raw mut attributes).cast())
            };
            // SAFETY: allocated by the conversion above, and the pipe has its own copy.
            unsafe { LocalFree(descriptor) };
            let pipe = pipe.with_context(|| format!("cannot make {path}"))?;
            Ok(Self {
                path: path.into(),
                pipe,
            })
        }

        pub async fn accept(self) -> Result<NamedPipeServer> {
            self.pipe.connect().await?;
            Ok(self.pipe)
        }
    }
}
