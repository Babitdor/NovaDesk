//! When a routine runs next. Wall-clock times are the user's local time.
//!
//! ponytail: three shapes (once, daily/weekdays at HH:MM, every N minutes)
//! instead of cron; add cron expressions when a routine needs, say, "first
//! Monday of the month".

use chrono::{DateTime, Datelike, Duration, Local, NaiveTime, TimeZone, Weekday};

use super::store::{Routine, RoutineSpec};
use crate::error::AppError;

pub fn parse_time(text: &str) -> Result<NaiveTime, AppError> {
    NaiveTime::parse_from_str(text.trim(), "%H:%M")
        .map_err(|_| AppError::Tools(format!("time must be 24h HH:MM, got {text:?}")))
}

/// Parses a local date-time such as `2026-12-10 08:30` or `2026-12-10T08:30`.
pub fn parse_local(text: &str) -> Result<i64, AppError> {
    let text = text.trim().replacen('T', " ", 1);
    let naive = chrono::NaiveDateTime::parse_from_str(&text, "%Y-%m-%d %H:%M").map_err(|_| {
        AppError::Tools(format!("at must be a local YYYY-MM-DD HH:MM, got {text:?}"))
    })?;
    Local
        .from_local_datetime(&naive)
        .earliest()
        .map(|at| at.timestamp_millis())
        .ok_or_else(|| AppError::Tools("that local time does not exist (clock change)".into()))
}

/// The first run strictly after `after` (epoch ms), or None for a spent `Once`.
pub fn next_after(spec: &RoutineSpec, after: i64) -> Option<i64> {
    match spec {
        RoutineSpec::Once | RoutineSpec::Webhook { .. } => None,
        RoutineSpec::Every { minutes } => Some(after + i64::from((*minutes).max(1)) * 60_000),
        RoutineSpec::Daily { time, weekdays } => {
            let time = parse_time(time).ok()?;
            let from = Local.timestamp_millis_opt(after).single()?;
            (0..9).find_map(|offset| {
                let day = from.date_naive() + Duration::days(offset);
                if *weekdays && matches!(day.weekday(), Weekday::Sat | Weekday::Sun) {
                    return None;
                }
                let at: DateTime<Local> =
                    Local.from_local_datetime(&day.and_time(time)).earliest()?;
                (at.timestamp_millis() > after).then(|| at.timestamp_millis())
            })
        }
    }
}

/// How long a check may run before it counts as failed.
const CHECK_TIME: std::time::Duration = std::time::Duration::from_secs(30);
/// How much of a check's output wakes the bot.
const CHECK_CHARS: usize = 8000;

#[derive(Debug, PartialEq, Eq)]
pub enum Check {
    /// It printed nothing: the tick passes without waking the bot.
    Nothing,
    /// It printed this: wake the bot with it.
    Wake(String),
    /// It could not run, ran too long, or failed with a message.
    Failed(String),
}

/// Runs a routine's check in `cwd` through the system shell.
///
/// ponytail: a plain shell command, not a sandboxed script; it runs as the
/// owner, which is why only the owner can write one. Exit status matters only
/// when nothing was printed: a message on stderr then counts as a failure, and
/// silence (`grep -q`) as "nothing new".
pub async fn run_check(command: &str, cwd: &std::path::Path) -> Check {
    #[cfg(windows)]
    let mut shell = {
        let mut shell = tokio::process::Command::new("powershell");
        shell.args(["-NoProfile", "-NonInteractive", "-Command", command]);
        shell.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        shell
    };
    #[cfg(not(windows))]
    let mut shell = {
        let mut shell = tokio::process::Command::new("sh");
        shell.args(["-c", command]);
        shell
    };
    shell
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    let out = match tokio::time::timeout(CHECK_TIME, shell.output()).await {
        Ok(Ok(out)) => out,
        Ok(Err(error)) => return Check::Failed(format!("could not start: {error}")),
        Err(_) => return Check::Failed(format!("took more than {} s", CHECK_TIME.as_secs())),
    };
    let said = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    if !said.is_empty() {
        return Check::Wake(said.chars().take(CHECK_CHARS).collect());
    }
    let complaint = String::from_utf8_lossy(&out.stderr).trim().to_owned();
    if !out.status.success() && !complaint.is_empty() {
        return Check::Failed(complaint.chars().take(500).collect());
    }
    Check::Nothing
}

/// What the clock does with an enabled routine.
#[derive(Debug, PartialEq, Eq)]
pub enum Due {
    Wait,
    /// Overdue by more than `late_ms`: the app was closed. Record it, do not run it.
    Missed,
    Run(&'static str),
}

/// Whether a routine runs now. `startup` is the clock's first tick after the app opened.
pub fn due(routine: &Routine, now: i64, startup: bool, late_ms: i64) -> Due {
    if matches!(routine.spec, RoutineSpec::Webhook { .. }) {
        return Due::Wait;
    }
    let on_start = startup && routine.on_start;
    if routine.next_at > now {
        return if on_start {
            Due::Run("startup")
        } else {
            Due::Wait
        };
    }
    if on_start {
        Due::Run("startup")
    } else if now - routine.next_at > late_ms {
        Due::Missed
    } else {
        Due::Run("schedule")
    }
}

pub fn describe(spec: &RoutineSpec, next_at: i64) -> String {
    match spec {
        RoutineSpec::Once => Local
            .timestamp_millis_opt(next_at)
            .single()
            .map_or("once".into(), |at| {
                format!("once at {}", at.format("%Y-%m-%d %H:%M"))
            }),
        RoutineSpec::Daily {
            time,
            weekdays: true,
        } => format!("weekdays at {time}"),
        RoutineSpec::Daily { time, .. } => format!("every day at {time}"),
        RoutineSpec::Every { minutes } => format!("every {minutes} min"),
        RoutineSpec::Webhook { .. } => "when its webhook is called".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn local(text: &str) -> i64 {
        parse_local(text).unwrap()
    }

    #[test]
    fn daily_runs_later_today_or_tomorrow() {
        let spec = RoutineSpec::Daily {
            time: "08:30".into(),
            weekdays: false,
        };
        assert_eq!(
            next_after(&spec, local("2026-12-09 07:00")),
            Some(local("2026-12-09 08:30"))
        );
        assert_eq!(
            next_after(&spec, local("2026-12-09 08:30")),
            Some(local("2026-12-10 08:30"))
        );
    }

    #[test]
    fn weekdays_skip_the_weekend() {
        // 2026-12-11 is a Friday.
        let spec = RoutineSpec::Daily {
            time: "09:00".into(),
            weekdays: true,
        };
        assert_eq!(
            next_after(&spec, local("2026-12-11 10:00")),
            Some(local("2026-12-14 09:00"))
        );
    }

    fn routine(next_at: i64, on_start: bool) -> Routine {
        Routine {
            id: "r".into(),
            bot_id: "b".into(),
            name: "n".into(),
            prompt: "p".into(),
            spec: RoutineSpec::Every { minutes: 60 },
            next_at,
            enabled: true,
            created_at: 0,
            remember: false,
            on_start,
            last_report: String::new(),
            check: String::new(),
        }
    }

    #[test]
    fn a_routine_waits_runs_late_or_is_missed() {
        let hour = 3_600_000;
        assert_eq!(due(&routine(100, false), 50, false, hour), Due::Wait);
        assert_eq!(
            due(&routine(100, false), 100, false, hour),
            Due::Run("schedule")
        );
        assert_eq!(
            due(&routine(0, false), hour, false, hour),
            Due::Run("schedule")
        );
        assert_eq!(due(&routine(0, false), hour + 1, false, hour), Due::Missed);
    }

    #[test]
    fn a_routine_that_runs_at_start_runs_once_at_startup_even_when_missed_or_not_due() {
        let hour = 3_600_000;
        assert_eq!(
            due(&routine(0, true), 5 * hour, true, hour),
            Due::Run("startup")
        );
        assert_eq!(
            due(&routine(9 * hour, true), 5 * hour, true, hour),
            Due::Run("startup")
        );
        // After startup it follows its schedule like any other.
        assert_eq!(
            due(&routine(9 * hour, true), 5 * hour, false, hour),
            Due::Wait
        );
        assert_eq!(due(&routine(0, true), 5 * hour, false, hour), Due::Missed);
    }

    #[tokio::test]
    async fn a_check_wakes_the_bot_only_with_what_it_prints() {
        let here = std::env::temp_dir();
        assert_eq!(run_check("echo hi", &here).await, Check::Wake("hi".into()));
        assert_eq!(run_check("echo ''", &here).await, Check::Nothing);
        assert_eq!(run_check("exit 3", &here).await, Check::Nothing);
        assert!(
            matches!(
                run_check("[Console]::Error.WriteLine('oops'); exit 3", &here).await,
                Check::Failed(message) if message.contains("oops")
            ) || cfg!(not(windows))
        );
    }

    #[test]
    fn a_webhook_never_runs_on_the_clock() {
        let mut hook = routine(0, true);
        hook.spec = RoutineSpec::Webhook { secret: "k".into() };
        assert_eq!(due(&hook, 99, true, 1), Due::Wait);
        assert_eq!(next_after(&hook.spec, 0), None);
    }

    #[test]
    fn every_and_once() {
        assert_eq!(
            next_after(&RoutineSpec::Every { minutes: 15 }, 0),
            Some(900_000)
        );
        assert_eq!(next_after(&RoutineSpec::Once, 0), None);
        assert!(parse_time("25:00").is_err());
        assert!(parse_local("tomorrow").is_err());
    }
}
