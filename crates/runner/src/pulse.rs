//! When the runner's own work last moved: the job's thread coming back to one of its loops, or bytes
//! moving through a transfer or an archive of its own (a checkout's pack and files, an artifact, a cache). A report said again for the runner is not a
//! beat, so a call of its own that never returns shows here as silence, however alive the job looks.

use std::io::Read;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Clone)]
pub struct Pulse(Arc<Mutex<Instant>>);

impl Default for Pulse {
    fn default() -> Pulse {
        Pulse(Arc::new(Mutex::new(Instant::now())))
    }
}

impl Pulse {
    pub fn beat(&self) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
    }

    /// `inner`, beating this whenever bytes come from it.
    pub fn reading<R>(&self, inner: R) -> Beating<R> {
        Beating { inner, pulse: self.clone() }
    }

    /// Since the last beat.
    pub fn quiet(&self) -> Duration {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).elapsed()
    }
}

/// A reader that beats `pulse` whenever bytes come: a large transfer that's moving is never stuck.
pub struct Beating<R> {
    pub inner: R,
    pub pulse: Pulse,
}

impl<R: Read> Read for Beating<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        if n > 0 {
            self.pulse.beat();
        }
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bytes_beat_and_silence_does_not() {
        let p = Pulse::default();
        std::thread::sleep(Duration::from_millis(30));
        assert!(p.quiet() >= Duration::from_millis(30));
        let mut r = Beating { inner: &b"abc"[..], pulse: p.clone() };
        let mut buf = [0u8; 8];
        assert_eq!(r.read(&mut buf).unwrap(), 3);
        assert!(p.quiet() < Duration::from_millis(30));
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(r.read(&mut buf).unwrap(), 0, "the end is no beat");
        assert!(p.quiet() >= Duration::from_millis(30));
    }
}
