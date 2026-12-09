//! The transcript tailer (`docs/design/c1-claude-adapter.md` D10, D13, D14; C1-8 to C1-10;
//! agy lines: `docs/design/a1-agy-adapter.md` D5): one [`TranscriptTailer`] per live, bound
//! Claude or agy launch with a transcript path, reading lines in the launch's dialect. It
//! polls the file every second on a blocking task, stores assistant text and lines it cannot
//! interpret with their cursor through `append_transcript`, and starts a new generation
//! whenever continuity is disproved.

mod acc;
mod agy;
mod claude;
mod json;
mod line;
mod read;
mod tailer;

#[cfg(test)]
mod tests;

#[cfg(test)]
pub(crate) use read::{BATCH_LINES, DROPPED_OFF_BLOCKING, FINAL_TRIES};
#[cfg(test)]
pub(crate) use tailer::read_probe;
pub(crate) use tailer::{Mode, TAIL_POLL, Tailers};
